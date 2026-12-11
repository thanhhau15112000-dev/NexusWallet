import { Hono } from 'hono';
import { deleteCookie, setCookie } from 'hono/cookie';
import { z } from 'zod';
import { PubkeySchema } from '@nexus/shared';
import {
  SESSION_COOKIE_NAME,
  createAuthChallenge,
  createMcpToken,
  getSession,
  isOriginAllowed,
  revokeSessionFromCookie,
  verifyLoginChallenge,
} from '../auth.js';
import { requireSessionCookieSecret } from '../config.js';
import { signCookieValue } from '../crypto.js';
import {
  getRuntime,
  isHttpsRequest,
  mcpClientConfig,
  mcpTokenStatus,
  parseBody,
  type AppContext,
  type AppEnv,
} from './helpers.js';

const ChallengeBody = z.object({ pubkey: PubkeySchema });
const LoginBody = z.object({
  challengeId: z.string().regex(/^[a-f0-9]{64}$/i),
  pubkey: PubkeySchema,
  signature: z.string().trim().min(32).max(200),
});

export function createAuthRoutes(): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();

  const handleHealth = async (c: AppContext) => {
    const runtime = getRuntime(c);
    const models = runtime.model.describe();
    try {
      const row = await runtime.env.DB.prepare('SELECT 1 AS ok').first<{ ok: number }>();
      if (!row || row.ok !== 1) {
        return c.json(
          {
            ok: false,
            status: 'degraded',
            service: 'purseri-api',
            env: runtime.config.APP_ENV,
            agentId: runtime.config.AGENT_ID,
            cluster: runtime.config.SOLANA_CLUSTER,
            authRequired: true,
            models,
            commit: runtime.config.GIT_COMMIT,
            db: 'error',
          },
          503,
        );
      }
      return c.json(
        {
          ok: true,
          status: 'ok',
          service: 'purseri-api',
          env: runtime.config.APP_ENV,
          agentId: runtime.config.AGENT_ID,
          cluster: runtime.config.SOLANA_CLUSTER,
          authRequired: true,
          models,
          commit: runtime.config.GIT_COMMIT,
          db: 'ok',
        },
        200,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : 'db check failed';
      console.error(JSON.stringify({ event: 'health.db_error', message }));
      return c.json(
        {
          ok: false,
          status: 'degraded',
          service: 'purseri-api',
          env: runtime.config.APP_ENV,
          agentId: runtime.config.AGENT_ID,
          cluster: runtime.config.SOLANA_CLUSTER,
          authRequired: true,
          models,
          commit: runtime.config.GIT_COMMIT,
          db: 'error',
        },
        503,
      );
    }
  };

  routes.get('/health', handleHealth);
  routes.get('/api/health', handleHealth);

  routes.post('/api/auth/challenge', async (c) => {
    const runtime = getRuntime(c);
    const { pubkey } = await parseBody(c, ChallengeBody);
    const origin = c.req.header('origin');
    if (origin && !isOriginAllowed(origin, runtime.config)) {
      return c.json({ error: 'origin_not_allowed' }, 403);
    }
    const fallbackOrigin = runtime.config.allowedOrigins[0] ?? new URL(c.req.url).origin;
    const challenge = await createAuthChallenge(
      runtime.repos,
      runtime.config,
      pubkey,
      origin ?? fallbackOrigin,
    );
    if (!challenge) return c.json({ error: 'wallet_not_allowed' }, 403);
    return c.json(challenge);
  });

  routes.post('/api/auth/login', async (c) => {
    const runtime = getRuntime(c);
    const { challengeId, pubkey, signature } = await parseBody(c, LoginBody);
    const origin = c.req.header('origin');
    if (origin && !isOriginAllowed(origin, runtime.config)) {
      return c.json({ error: 'origin_not_allowed' }, 403);
    }

    const session = await verifyLoginChallenge(runtime.repos, runtime.config, {
      challengeId,
      pubkey,
      signature,
    });
    if (!session) return c.json({ error: 'invalid_login_signature' }, 401);

    const signed = await signCookieValue(
      session.token,
      requireSessionCookieSecret(runtime.config),
    );
    setCookie(c, SESSION_COOKIE_NAME, signed, {
      httpOnly: true,
      secure: isHttpsRequest(c),
      sameSite: 'Strict',
      path: '/',
      maxAge: runtime.config.AUTH_SESSION_TTL_SECONDS,
    });
    return c.json({ authenticated: true, owner: pubkey, expiresAt: session.expiresAt });
  });

  routes.get('/api/auth/session', async (c) => {
    const runtime = getRuntime(c);
    const session = await getSession(c, runtime.config, runtime.repos);
    if (!session) {
      return c.json({ authenticated: false, owner: null, expiresAt: null, isAdmin: false });
    }
    return c.json({
      authenticated: true,
      owner: session.owner,
      expiresAt: session.expiresAt,
      isAdmin: session.isAdmin,
    });
  });

  routes.post('/api/auth/logout', async (c) => {
    const runtime = getRuntime(c);
    await revokeSessionFromCookie(c, runtime.config, runtime.repos);
    deleteCookie(c, SESSION_COOKIE_NAME, {
      httpOnly: true,
      secure: isHttpsRequest(c),
      sameSite: 'Strict',
      path: '/',
    });
    return c.json({ authenticated: false });
  });

  // MCP config & token rotation require a wallet-signed session (never an MCP token).
  routes.get('/api/mcp/config', async (c) => {
    const runtime = getRuntime(c);
    const session = await getSession(c, runtime.config, runtime.repos);
    if (!session?.owner) return c.json({ error: 'authentication_required' }, 401);
    c.header('cache-control', 'no-store');
    await runtime.getUserContext(session.owner);
    return c.json(await mcpTokenStatus(runtime.config, runtime.repos, session.owner));
  });

  routes.post('/api/mcp/token/rotate', async (c) => {
    const runtime = getRuntime(c);
    const session = await getSession(c, runtime.config, runtime.repos);
    if (!session?.owner) return c.json({ error: 'authentication_required' }, 401);
    c.header('cache-control', 'no-store');
    await runtime.getUserContext(session.owner);
    const token = await createMcpToken(runtime.repos, session.owner);
    return c.json(mcpClientConfig(runtime.config, session.owner, token));
  });

  return routes;
}
