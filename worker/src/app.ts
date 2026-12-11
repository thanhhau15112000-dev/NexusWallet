import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { ZodError } from 'zod';
import {
  PUBLIC_ACTION_PATH_PREFIX,
  PUBLIC_AUTH_PATHS,
  isOriginAllowed,
  resolveRequestIdentity,
} from './auth.js';
import { CHROME_EXTENSION_ORIGIN, ConfigError } from './config.js';
import { createWorkerRuntime } from './context.js';
import type { WorkerSecrets } from './db/types.js';
import { checkRateLimit } from './rate-limit.js';
import { createActionsRoutes } from './routes/actions-routes.js';
import { createAgentRoutes } from './routes/agent-routes.js';
import { createAuthRoutes } from './routes/auth-routes.js';
import { matchedRoutePattern, type AppEnv } from './routes/helpers.js';
import { createMcpRoutes } from './routes/mcp-routes.js';
import { createTaskVaultRoutes } from './routes/task-vault-routes.js';

export function createApp(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.use('*', async (c, next) => {
    const start = Date.now();
    const runtime = createWorkerRuntime(c.env as Env & WorkerSecrets);
    c.set('runtime', runtime);
    await next();
    const pathname = new URL(c.req.url).pathname;
    console.log(
      JSON.stringify({
        event: 'http.request',
        method: c.req.method,
        path: pathname,
        status: c.res.status,
        durationMs: Date.now() - start,
        env: runtime.config.APP_ENV,
      }),
    );
  });

  app.use('*', async (c, next) => {
    const pathname = new URL(c.req.url).pathname;
    if (
      pathname.startsWith(PUBLIC_ACTION_PATH_PREFIX) ||
      pathname === '/.well-known/actions.json'
    ) {
      return next();
    }
    const runtime = c.get('runtime');
    const middleware = cors({
      origin: (origin) => {
        if (!origin) return '*';
        const allowed =
          runtime.config.allowedOrigins.includes(origin) ||
          CHROME_EXTENSION_ORIGIN.test(origin) ||
          isOriginAllowed(origin, runtime.config);
        return allowed ? origin : null;
      },
      allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
      allowHeaders: ['Content-Type', 'Authorization'],
      credentials: true,
    });
    return middleware(c, next);
  });

  app.use('*', async (c, next) => {
    const runtime = c.get('runtime');
    const pathname = new URL(c.req.url).pathname;
    const pattern = matchedRoutePattern(c);

    const rateResult = await checkRateLimit(c, runtime.config, runtime.repos, pattern, pathname);
    if (!rateResult.allowed) {
      return rateResult.response;
    }

    if (!pathname.startsWith('/api/')) {
      return next();
    }

    const mutating = !['GET', 'HEAD', 'OPTIONS'].includes(c.req.method);
    const isPublicAction = pathname.startsWith(PUBLIC_ACTION_PATH_PREFIX);
    const origin = c.req.header('origin');
    if (mutating && !isPublicAction && origin && !isOriginAllowed(origin, runtime.config)) {
      return c.json({ error: 'origin_not_allowed' }, 403);
    }

    if (PUBLIC_AUTH_PATHS.has(pathname) || isPublicAction || c.req.method === 'OPTIONS') {
      return next();
    }

    const identity = await resolveRequestIdentity(c, runtime.config, runtime.repos, pattern);
    if (!identity) {
      return c.json({ error: 'authentication_required' }, 401);
    }

    return next();
  });

  app.onError((err, c) => {
    if (err instanceof ZodError) {
      return c.json({ error: 'invalid_request', issues: err.issues }, 400);
    }
    if (err instanceof SyntaxError || (err instanceof Error && err.message === 'invalid JSON request body')) {
      return c.json({ error: 'invalid_request', message: err.message }, 400);
    }
    if (err instanceof ConfigError) {
      return c.json({ error: 'configuration_error', message: err.message }, 503);
    }
    const pathname = new URL(c.req.url).pathname;
    const message = err instanceof Error ? err.message : 'unexpected error';
    console.error(
      JSON.stringify({
        event: 'http.error',
        method: c.req.method,
        path: pathname,
        message,
      }),
    );
    return c.json({ error: 'internal_error', message }, 500);
  });

  app.route('/', createAuthRoutes());
  app.route('/', createActionsRoutes());
  app.route('/', createAgentRoutes());
  app.route('/', createTaskVaultRoutes());
  app.route('/', createMcpRoutes(app));

  app.notFound(async (c) => {
    const pathname = new URL(c.req.url).pathname;
    if (
      pathname === '/api' ||
      pathname.startsWith('/api/') ||
      pathname === '/mcp' ||
      pathname.startsWith('/mcp/')
    ) {
      return c.json({ error: 'not_found' }, 404);
    }
    if (c.env?.ASSETS) {
      return c.env.ASSETS.fetch(c.req.raw);
    }
    return c.json({ error: 'not_found' }, 404);
  });

  return app;
}
