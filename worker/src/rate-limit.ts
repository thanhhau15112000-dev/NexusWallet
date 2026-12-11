import type { Context } from 'hono';
import { AGENT_ERROR_REMEDIATION } from '@nexus/shared';
import { resolveRequestIdentity, verifyMcpToken } from './auth.js';
import type { WorkerConfig } from './config.js';
import type { Repositories } from './db/index.js';

export type RateRule = {
  id: string;
  limit: number;
  windowMs: number;
  by: 'ip' | 'owner';
};

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const authRule = (id: string): RateRule => ({ id, limit: 10, windowMs: MINUTE, by: 'ip' });
const faucetRule = (id: string): RateRule => ({ id, limit: 5, windowMs: HOUR, by: 'ip' });
const proposeRule: RateRule = { id: 'propose', limit: 30, windowMs: MINUTE, by: 'owner' };

export const DEFAULT_RATE_RULES: Record<string, RateRule> = {
  'POST /api/auth/challenge': authRule('auth.challenge'),
  'POST /api/auth/login': authRule('auth.login'),
  'POST /api/agent/claim-seed': faucetRule('claim-seed'),
  'POST /api/agent/airdrop': faucetRule('airdrop'),
  'POST /api/agent/intents': proposeRule,
  'POST /api/agent/x402/resolve': proposeRule,
  'POST /api/agent/x402/fetch': proposeRule,
  'POST /api/tasks/:taskId/payments': proposeRule,
  'POST /api/commands': proposeRule,
  'POST /mcp': { id: 'mcp', limit: 600, windowMs: MINUTE, by: 'owner' },
};

export const DEFAULT_FALLBACK_RULE: RateRule = { id: 'api', limit: 240, windowMs: MINUTE, by: 'owner' };

const IPV6_CHECK_RE = /^[0-9a-f:]+$/i;

/** Normalize IPv6 client addresses to their /64 prefix so one host cannot rotate IIDs. */
export function addressBucket(ip: string): string {
  const address = (ip.split('%')[0] ?? ip).trim();
  if (!address.includes(':') || address.toLowerCase().startsWith('::ffff:')) {
    return address;
  }
  if (!IPV6_CHECK_RE.test(address)) {
    return address;
  }
  const [head = '', tail] = address.toLowerCase().split('::');
  const headGroups = head ? head.split(':') : [];
  const tailGroups = tail ? tail.split(':') : [];
  const missing = 8 - headGroups.length - tailGroups.length;
  if (missing < 0) return address;
  const groups =
    tail === undefined
      ? headGroups
      : [...headGroups, ...Array<string>(missing).fill('0'), ...tailGroups];
  return `${groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

export function clientIp(c: Context): string {
  const cfIp = c.req.header('cf-connecting-ip');
  if (cfIp) return cfIp.trim();
  const forwarded = c.req.header('x-forwarded-for');
  if (forwarded) {
    const first = forwarded.split(',')[0]?.trim();
    if (first) return first;
  }
  return '127.0.0.1';
}

export async function checkRateLimit(
  c: Context,
  config: WorkerConfig,
  repos: Repositories,
  routePattern: string,
  pathname: string,
): Promise<{ allowed: true } | { allowed: false; response: Response }> {
  if (c.req.method === 'OPTIONS') return { allowed: true };
  const rule =
    DEFAULT_RATE_RULES[`${c.req.method} ${routePattern}`] ??
    (pathname.startsWith('/api/') ? DEFAULT_FALLBACK_RULE : null);
  if (!rule) return { allowed: true };

  let key = `${rule.id}|ip:${addressBucket(clientIp(c))}`;
  if (rule.by === 'owner') {
    const tokenOwner =
      routePattern === '/mcp'
        ? await verifyMcpToken(repos, c.req.header('authorization'))
        : null;
    const identity = tokenOwner
      ? { kind: 'token' as const, owner: tokenOwner }
      : await resolveRequestIdentity(c, config, repos, routePattern);
    if (identity) {
      key = `${rule.id}|${identity.kind}:${identity.owner}`;
    }
  }

  const result = await repos.rateLimits.hit(key, rule.limit, rule.windowMs);
  if (result.allowed) return { allowed: true };

  return {
    allowed: false,
    response: c.json(
      {
        error: 'RATE_LIMITED',
        code: 'RATE_LIMITED',
        message: `Too many requests. Retry in ${result.retryAfterSeconds} seconds.`,
        remediation: AGENT_ERROR_REMEDIATION.RATE_LIMITED,
        details: { retryAfterSeconds: result.retryAfterSeconds },
      },
      429,
      { 'retry-after': String(result.retryAfterSeconds) },
    ),
  };
}
