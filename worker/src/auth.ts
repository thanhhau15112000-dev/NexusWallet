import type { Context } from 'hono';
import { getCookie } from 'hono/cookie';
import {
  LOCAL_ORIGIN_REGEX,
  requireSessionCookieSecret,
  type WorkerConfig,
} from './config.js';
import {
  randomBase64Url,
  randomNonce,
  safeEqual,
  sha256Hex,
  verifyCookieValue,
  verifyMessageSignature,
} from './crypto.js';
import type { Repositories } from './db/index.js';

export const SESSION_COOKIE_NAME = 'nexus_session';
const CHALLENGE_TTL_MS = 2 * 60 * 1000;

export const PUBLIC_AUTH_PATHS = new Set([
  '/api/health',
  '/api/auth/challenge',
  '/api/auth/login',
  '/api/auth/session',
  '/api/auth/logout',
]);

export const PUBLIC_ACTION_PATH_PREFIX = '/api/actions/';

const BEARER_RE = /^Bearer (nxp_([1-9A-HJ-NP-Za-km-z]{32,44})_[A-Za-z0-9_-]{43})$/;

export const MCP_ROUTES = new Set([
  'GET /api/state',
  'GET /api/requests',
  'GET /api/requests/:id',
  'POST /api/agent/intents',
  'POST /api/agent/x402/resolve',
  'POST /api/agent/x402/fetch',
  'GET /api/tasks',
  'GET /api/tasks/:taskId',
  'POST /api/tasks/:taskId/payments',
]);

export type RequestIdentity = {
  kind: 'session' | 'token';
  owner: string;
  isAdmin: boolean;
};

export function isOriginAllowed(origin: string | undefined, config: WorkerConfig): boolean {
  if (!origin) return true;
  if (config.allowedOrigins.includes(origin)) return true;
  if (LOCAL_ORIGIN_REGEX.test(origin)) return true;
  return false;
}

export function remoteMcpUrl(config: WorkerConfig, fallbackOrigin?: string): string {
  const origin = config.allowedOrigins[0] ?? fallbackOrigin ?? 'https://purseri.com';
  return `${origin}/mcp`;
}

export async function createAuthChallenge(
  repos: Repositories,
  config: WorkerConfig,
  pubkey: string,
  origin: string,
): Promise<{ challengeId: string; message: string; expiresAt: string } | null> {
  if (config.allowedOwners.length > 0 && !config.allowedOwners.includes(pubkey)) {
    return null;
  }

  const challengeId = randomNonce(32);
  const now = Date.now();
  const expiresAt = now + CHALLENGE_TTL_MS;
  const message = [
    'nexusPay login',
    `Origin: ${origin}`,
    `Wallet: ${pubkey}`,
    `Nonce: ${randomNonce(32)}`,
    `Issued At: ${new Date(now).toISOString()}`,
    `Expires At: ${new Date(expiresAt).toISOString()}`,
    '',
    'This signature only establishes a login session. It does not authorize a transaction.',
  ].join('\n');

  await repos.sessions.createChallenge({
    challengeId,
    pubkey,
    message,
    expiresAt,
  });

  return { challengeId, message, expiresAt: new Date(expiresAt).toISOString() };
}

export async function verifyLoginChallenge(
  repos: Repositories,
  config: WorkerConfig,
  input: { challengeId: string; pubkey: string; signature: string },
): Promise<{ token: string; expiresAt: string; owner: string } | null> {
  const now = Date.now();
  const challenge = await repos.sessions.consumeChallenge(input.challengeId, now);
  if (!challenge || challenge.pubkey !== input.pubkey) {
    return null;
  }

  if (
    !verifyMessageSignature({
      message: challenge.message,
      signatureBase58: input.signature,
      pubkeyBase58: input.pubkey,
    })
  ) {
    return null;
  }

  const token = randomBase64Url(32);
  const tokenHash = await sha256Hex(token);
  const expiresAt = now + config.AUTH_SESSION_TTL_SECONDS * 1000;
  await repos.sessions.createSession({
    tokenHash,
    ownerPubkey: input.pubkey,
    expiresAt,
    createdAt: now,
  });

  return { token, expiresAt: new Date(expiresAt).toISOString(), owner: input.pubkey };
}

export async function getSession(
  c: Context,
  config: WorkerConfig,
  repos: Repositories,
): Promise<{ owner: string; expiresAt: string; isAdmin: boolean } | null> {
  const rawCookie = getCookie(c, SESSION_COOKIE_NAME);
  if (!rawCookie || !config.sessionCookieSecret) return null;
  const unsigned = await verifyCookieValue(rawCookie, requireSessionCookieSecret(config));
  if (!unsigned) return null;

  const tokenHash = await sha256Hex(unsigned);
  const session = await repos.sessions.getSession(tokenHash, Date.now());
  if (!session) return null;

  return {
    owner: session.ownerPubkey,
    expiresAt: new Date(session.expiresAt).toISOString(),
    isAdmin: Boolean(config.adminPubkey && session.ownerPubkey === config.adminPubkey),
  };
}

export async function revokeSessionFromCookie(
  c: Context,
  config: WorkerConfig,
  repos: Repositories,
): Promise<void> {
  const rawCookie = getCookie(c, SESSION_COOKIE_NAME);
  if (!rawCookie || !config.sessionCookieSecret) return;
  const unsigned = await verifyCookieValue(rawCookie, config.sessionCookieSecret);
  if (!unsigned) return;
  const tokenHash = await sha256Hex(unsigned);
  await repos.sessions.revokeSession(tokenHash);
}

export async function createMcpToken(repos: Repositories, owner: string): Promise<string> {
  const token = `nxp_${owner}_${randomBase64Url(32)}`;
  const hash = await sha256Hex(token);
  await repos.tenants.setMcpTokenHash(owner, hash);
  return token;
}

export async function verifyMcpToken(
  repos: Repositories,
  authorization: string | undefined,
): Promise<string | null> {
  const match = BEARER_RE.exec(authorization ?? '');
  if (!match) return null;
  const presented = match[1];
  const owner = match[2];
  if (!presented || !owner) return null;

  const storedHash = await repos.tenants.getMcpTokenHash(owner);
  if (!storedHash) return null;

  const presentedHash = await sha256Hex(presented);
  return (await safeEqual(storedHash, presentedHash)) ? owner : null;
}

export async function mcpOwnerFor(
  repos: Repositories,
  method: string,
  routePattern: string,
  authorization: string | undefined,
): Promise<string | null> {
  if (!MCP_ROUTES.has(`${method} ${routePattern}`)) return null;
  return verifyMcpToken(repos, authorization);
}

export async function resolveRequestIdentity(
  c: Context,
  config: WorkerConfig,
  repos: Repositories,
  routePattern: string,
): Promise<RequestIdentity | null> {
  const session = await getSession(c, config, repos);
  if (session) {
    return { kind: 'session', owner: session.owner, isAdmin: session.isAdmin };
  }
  const tokenOwner = await mcpOwnerFor(
    repos,
    c.req.method,
    routePattern,
    c.req.header('authorization'),
  );
  if (tokenOwner) {
    return {
      kind: 'token',
      owner: tokenOwner,
      isAdmin: Boolean(config.adminPubkey && tokenOwner === config.adminPubkey),
    };
  }
  return null;
}
