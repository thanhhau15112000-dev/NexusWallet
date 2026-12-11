import type { Context } from 'hono';
import { matchedRoutes } from 'hono/route';
import type { z } from 'zod';
import type { Policy } from '@nexus/shared';
import { remoteMcpUrl, resolveRequestIdentity } from '../auth.js';
import type { WorkerConfig } from '../config.js';
import type { UserContext, WorkerRuntime } from '../context.js';
import type { Repositories } from '../db/index.js';
import type { WorkerSecrets } from '../db/types.js';

export type AppEnv = {
  Bindings: Env & WorkerSecrets;
  Variables: {
    runtime: WorkerRuntime;
  };
};

export type AppContext = Context<AppEnv>;

export function getRuntime(c: AppContext): WorkerRuntime {
  return c.get('runtime');
}

export async function parseBody<S extends z.ZodTypeAny>(
  c: AppContext,
  schema: S,
  options: { allowEmpty?: boolean } = {},
): Promise<z.infer<S>> {
  const text = await c.req.text();
  if (!text.trim()) {
    if (options.allowEmpty) {
      return schema.parse({}) as z.infer<S>;
    }
    return schema.parse(undefined) as z.infer<S>;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('invalid JSON request body');
  }
  return schema.parse(raw) as z.infer<S>;
}

export function matchedRoutePattern(c: Context): string {
  const routes = matchedRoutes(c);
  for (let i = routes.length - 1; i >= 0; i -= 1) {
    const r = routes[i];
    if (r && r.path !== '*') return r.path;
  }
  return '';
}

export async function resolveUserContext(c: AppContext): Promise<UserContext> {
  const runtime = getRuntime(c);
  const pattern = matchedRoutePattern(c);
  const identity = await resolveRequestIdentity(c, runtime.config, runtime.repos, pattern);
  if (identity?.owner) {
    return runtime.getUserContext(identity.owner);
  }
  return runtime.getUserContext(runtime.config.adminPubkey);
}

export function publicPolicy(policy: Policy) {
  return {
    ...policy,
    maxSolPerTx: policy.maxSolLamportsPerTx / 1_000_000_000,
    maxSolPerDay:
      policy.maxSolLamportsPerDay === null ? null : policy.maxSolLamportsPerDay / 1_000_000_000,
  };
}

export async function mcpTokenStatus(
  config: WorkerConfig,
  repos: Repositories,
  owner: string,
) {
  const tokenHash = await repos.tenants.getMcpTokenHash(owner);
  return {
    owner,
    url: remoteMcpUrl(config),
    hasToken: Boolean(tokenHash),
    token: null,
  };
}

export function mcpClientConfig(config: WorkerConfig, owner: string, token: string) {
  const url = remoteMcpUrl(config);
  const authorization = `Bearer ${token}`;
  return {
    owner,
    url,
    hasToken: true as const,
    token,
    claudeCode: `claude mcp add --transport http nexuspay ${url} --header "Authorization: ${authorization}"`,
    codexToml: [
      '[mcp_servers.nexuspay]',
      `url = ${JSON.stringify(url)}`,
      `http_headers = { Authorization = ${JSON.stringify(authorization)} }`,
      'tool_timeout_sec = 90',
    ].join('\n'),
    antigravityJson: JSON.stringify(
      { mcpServers: { nexuspay: { serverUrl: url, headers: { Authorization: authorization } } } },
      null,
      2,
    ),
    claudeDesktopJson: JSON.stringify(
      {
        mcpServers: {
          nexuspay: {
            command: 'npx',
            args: ['-y', 'mcp-remote', url, '--header', 'Authorization:${AUTH_HEADER}'],
            env: { AUTH_HEADER: authorization },
          },
        },
      },
      null,
      2,
    ),
  };
}

export function isHttpsRequest(c: AppContext): boolean {
  try {
    return new URL(c.req.url).protocol === 'https:';
  } catch {
    return true;
  }
}
