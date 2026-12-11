import { Hono } from 'hono';
import { handleRemoteMcpRequest } from '@nexus/mcp/remote';
import { verifyMcpToken } from '../auth.js';
import { getRuntime, type AppEnv } from './helpers.js';

const HOP_BY_HOP = new Set(['connection', 'content-length', 'transfer-encoding', 'keep-alive']);

function toInternalWebRequest(original: Request): Request {
  const headers = new Headers();
  original.headers.forEach((value, key) => {
    if (!HOP_BY_HOP.has(key.toLowerCase())) {
      headers.set(key, value);
    }
  });
  return new Request(original.url, { method: original.method, headers });
}

export function createMcpRoutes(rootApp: Hono<AppEnv>): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();

  routes.post('/mcp', async (c) => {
    const runtime = getRuntime(c);
    const authorization = c.req.header('authorization');
    const owner = await verifyMcpToken(runtime.repos, authorization);
    if (!owner) {
      return c.json(
        {
          error: 'authentication_required',
          message:
            'Send Authorization: Bearer <MCP token> from the nexusPay dashboard (Wallet tab > Connect an AI agent).',
        },
        401,
        { 'www-authenticate': 'Bearer' },
      );
    }

    let parsedBody: unknown;
    try {
      parsedBody = await c.req.json();
    } catch {
      return c.json({ error: 'invalid_request', message: 'invalid JSON body' }, 400);
    }

    const agentToken = authorization!.slice('Bearer '.length);
    const dashboardUrl =
      runtime.config.allowedOrigins[0] ?? new URL(c.req.url).origin;

    let execCtx: Parameters<typeof rootApp.fetch>[2];
    try {
      execCtx = c.executionCtx;
    } catch {
      execCtx = undefined;
    }

    const fetchImpl: typeof fetch = (input, init) => {
      const targetUrl = new URL(String(input), 'http://nexus.internal');
      const internalReq = new Request(
        `${new URL(c.req.url).origin}${targetUrl.pathname}${targetUrl.search}`,
        init,
      );
      return Promise.resolve(rootApp.fetch(internalReq, c.env, execCtx));
    };

    const result = await handleRemoteMcpRequest(
      toInternalWebRequest(c.req.raw),
      parsedBody,
      {
        agentToken,
        ownerPubkey: owner,
        dashboardUrl,
        fetchImpl,
      },
    );

    const headers = new Headers();
    for (const [key, value] of Object.entries(result.headers)) {
      if (!HOP_BY_HOP.has(key.toLowerCase())) {
        headers.set(key, value);
      }
    }
    return new Response(result.body, { status: result.status, headers });
  });

  routes.on(['GET', 'DELETE'], '/mcp', (c) =>
    c.json({ error: 'method_not_allowed', message: 'use POST' }, 405, { allow: 'POST' }),
  );

  return routes;
}
