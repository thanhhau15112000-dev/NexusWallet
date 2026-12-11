import { Hono } from 'hono';
import { z } from 'zod';
import { PubkeySchema } from '@nexus/shared';
import { ApprovalError, approveRequest } from '../approvals.js';
import type { WorkerRuntime } from '../context.js';
import { getRuntime, parseBody, type AppContext, type AppEnv } from './helpers.js';

const ActionBody = z.object({
  account: PubkeySchema,
  signature: z.string().trim().min(32).max(200).optional(),
});

function setActionHeaders(c: AppContext): void {
  c.header('Access-Control-Allow-Origin', '*');
  c.header('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  c.header('Access-Control-Allow-Headers', 'Content-Type');
}

function actionOrigin(runtime: WorkerRuntime, requestUrl: string): string {
  return runtime.config.allowedOrigins[0] ?? new URL(requestUrl).origin;
}

async function resolveActionRequest(
  runtime: WorkerRuntime,
  requestId: string,
  owner: string | undefined,
) {
  if (owner && !PubkeySchema.safeParse(owner).success) {
    return { userCtx: null, request: null };
  }
  const targetOwner = owner ?? runtime.config.adminPubkey;
  const userCtx = await runtime.getExistingUserContext(targetOwner);
  if (!userCtx) return { userCtx: null, request: null };
  const request = await userCtx.repos.requests.getRequest(userCtx.ownerPubkey, requestId);
  return { userCtx, request };
}

export function createActionsRoutes(): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();

  routes.get('/.well-known/actions.json', (c) => {
    setActionHeaders(c);
    return c.json({
      rules: [
        {
          pathPattern: '/api/actions/approve/**',
          apiPath: '/api/actions/approve',
        },
      ],
    });
  });

  routes.get('/api/actions/approve/:requestId', async (c) => {
    const runtime = getRuntime(c);
    const requestId = c.req.param('requestId');
    const owner = c.req.query('owner');
    const { request } = await resolveActionRequest(runtime, requestId, owner);
    setActionHeaders(c);
    if (!request || !request.approval || request.status !== 'pending_approval') {
      return c.json({ error: 'approval_not_found' }, 404);
    }

    const origin = actionOrigin(runtime, c.req.url);
    const actionHref = `${origin}/api/actions/approve/${encodeURIComponent(requestId)}${
      owner ? `?owner=${encodeURIComponent(owner)}` : ''
    }`;
    const payload = request.approval.payload;
    const amount =
      payload.actionType === 'transfer_sol'
        ? `${payload.amount / 1_000_000_000} SOL`
        : `${payload.amount} tokens`;

    return c.json({
      icon: `${origin}/solana-logo-mark.svg`,
      title: 'Approve nexusPay agent transaction',
      description: `Approve ${amount} to ${payload.recipient}.`,
      label: 'Sign approval',
      links: {
        actions: [
          {
            label: 'Sign approval',
            href: actionHref,
            parameters: [{ name: 'account', label: 'Owner wallet address' }],
          },
        ],
      },
    });
  });

  routes.options('/api/actions/approve/:requestId', (c) => {
    setActionHeaders(c);
    return c.body(null, 204);
  });

  routes.post('/api/actions/approve/:requestId', async (c) => {
    const runtime = getRuntime(c);
    const requestId = c.req.param('requestId');
    const body = await parseBody(c, ActionBody);
    const { userCtx, request } = await resolveActionRequest(runtime, requestId, body.account);
    setActionHeaders(c);

    if (!userCtx || !request || !request.approval || request.status !== 'pending_approval') {
      return c.json({ error: 'approval_not_found' }, 404);
    }
    if (userCtx.ownerPubkey !== body.account) {
      return c.json(
        { error: 'wrong_signer', message: 'account is not the bound owner wallet' },
        403,
      );
    }

    if (body.signature) {
      try {
        const approved = await approveRequest(userCtx, {
          requestId,
          signature: body.signature,
          signerPubkey: body.account,
        });
        return c.json({
          type: 'message',
          message: 'Approval accepted; the agent is executing the transfer.',
          requestId,
          request: approved,
        });
      } catch (err) {
        if (err instanceof ApprovalError) {
          const status = err.code === 'not_found' ? 404 : 403;
          return c.json({ error: err.code, message: err.message }, status);
        }
        throw err;
      }
    }

    return c.json({
      type: 'message',
      message: request.approval.message,
      requestId,
      expiresAt: request.approval.payload.expiresAt,
      account: body.account,
    });
  });

  return routes;
}
