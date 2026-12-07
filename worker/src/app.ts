import { Hono } from 'hono';
import { ZodError } from 'zod';

export function createApp(): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();

  app.use('*', async (c, next) => {
    const start = Date.now();
    await next();
    const url = new URL(c.req.url);
    console.log(
      JSON.stringify({
        event: 'http.request',
        method: c.req.method,
        path: url.pathname,
        status: c.res.status,
        durationMs: Date.now() - start,
        env: c.env?.APP_ENV ?? 'unknown',
      }),
    );
  });

  app.onError((err, c) => {
    if (err instanceof ZodError) {
      return c.json({ error: 'invalid_request', issues: err.issues }, 400);
    }
    const url = new URL(c.req.url);
    const message = err instanceof Error ? err.message : 'unexpected error';
    console.error(
      JSON.stringify({
        event: 'http.error',
        method: c.req.method,
        path: url.pathname,
        message,
      }),
    );
    return c.json({ error: 'internal_error', message }, 500);
  });

  const handleHealth = async (c: {
    env: Env;
    json: (data: unknown, status?: 200 | 503) => Response;
  }) => {
    try {
      const row = await c.env.DB.prepare('SELECT 1 AS ok').first<{ ok: number }>();
      if (!row || row.ok !== 1) {
        return c.json(
          {
            status: 'degraded',
            service: 'purseri-api',
            env: c.env.APP_ENV,
            cluster: c.env.SOLANA_CLUSTER,
            db: 'error',
          },
          503,
        );
      }
      return c.json(
        {
          status: 'ok',
          service: 'purseri-api',
          env: c.env.APP_ENV,
          cluster: c.env.SOLANA_CLUSTER,
          db: 'ok',
        },
        200,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : 'db check failed';
      console.error(
        JSON.stringify({
          event: 'health.db_error',
          message,
        }),
      );
      return c.json(
        {
          status: 'degraded',
          service: 'purseri-api',
          env: c.env.APP_ENV,
          cluster: c.env.SOLANA_CLUSTER,
          db: 'error',
        },
        503,
      );
    }
  };

  app.get('/health', handleHealth);
  app.get('/api/health', handleHealth);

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
