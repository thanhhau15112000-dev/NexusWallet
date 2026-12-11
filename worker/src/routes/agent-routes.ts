import { Hono } from 'hono';
import { z } from 'zod';
import {
  AGENT_ERROR_REMEDIATION,
  AllowlistEntrySchema,
  ModelActionSchema,
  PubkeySchema,
  lamportsToSol,
  solToLamports,
  spentLamportsInWindow,
} from '@nexus/shared';
import { ApprovalError, approveRequest, cancelRequest, expirePendingApprovals } from '../approvals.js';
import { getSession } from '../auth.js';
import {
  FEE_BUFFER_LAMPORTS,
  explorerAddressUrl,
  getAgentHistory,
  getLamportBalance,
  isValidAddress,
  requestAirdrop,
} from '../chain.js';
import {
  SeedTransferFailedError,
  SeedTransferOutcomeUnknownError,
  dispenseInitialSeed,
} from '../funder.js';
import {
  IdempotencyConflictError,
  agentError,
  runAction,
  runCommand,
  type AgentAction,
} from '../pipeline.js';
import { fetchWithX402, resolveX402Payment } from '../x402.js';
import {
  getRuntime,
  parseBody,
  publicPolicy,
  resolveUserContext,
  type AppEnv,
} from './helpers.js';

const CommandBody = z.object({
  prompt: z.string().trim().min(1).max(600),
  idempotencyKey: z.string().trim().max(120).optional(),
});

const AgentActionBody = z.object({
  action: ModelActionSchema.refine(
    (action): action is AgentAction => action.type !== 'request_manual_approval',
    { message: 'request_manual_approval is not an executable action' },
  ),
  idempotencyKey: z.string().trim().max(120).optional(),
});

const X402ResolveBody = z.object({
  challenge: z.union([z.string(), z.record(z.string(), z.unknown())]),
  resourceUrl: z.string().url().optional(),
});

const X402FetchBody = z.object({
  url: z.string().url(),
  method: z.string().optional().default('GET'),
  headers: z.record(z.string(), z.string()).optional(),
  body: z.string().optional(),
});

const OwnerBody = z.object({ pubkey: PubkeySchema });

const PolicyBody = z.object({
  maxSolPerTx: z.number().nonnegative().max(1000),
  maxSolPerDay: z.number().nonnegative().max(100000).nullable().optional(),
  allowedRecipients: z.array(AllowlistEntrySchema).max(32),
  allowedMints: z.array(AllowlistEntrySchema).max(16),
  maxTokenAmountByMint: z.record(z.string(), z.number().nonnegative()).default({}),
});

const ApproveBody = z.object({
  signature: z.string().trim().min(32).max(200),
  signerPubkey: PubkeySchema,
});

const AirdropBody = z.object({ sol: z.number().positive().max(5).default(1) });
const SIGNATURE_RE = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;
const DAY_MS = 24 * 60 * 60 * 1000;
const INITIAL_SEED_LAMPORTS = 100_000_000;

export function createAgentRoutes(): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();

  routes.get('/api/state', async (c) => {
    const runtime = getRuntime(c);
    const userCtx = await resolveUserContext(c);
    await expirePendingApprovals(userCtx);

    const [session, tenant, currentPolicy, allRequests] = await Promise.all([
      getSession(c, runtime.config, runtime.repos),
      userCtx.repos.tenants.getTenant(userCtx.ownerPubkey),
      userCtx.getPolicy(),
      userCtx.repos.requests.listRequests(userCtx.ownerPubkey, 500),
    ]);

    let lamports: number | null = null;
    let rpcError: string | null = null;
    try {
      lamports = await getLamportBalance(userCtx.connection, userCtx.agentPubkey);
    } catch (err) {
      rpcError = err instanceof Error ? err.message : String(err);
    }

    const isAdmin = Boolean(
      session?.isAdmin || (session?.owner && session.owner === runtime.config.adminPubkey),
    );
    const masterFunder = isAdmin ? await runtime.getMasterFunder() : null;
    let masterFunderBalance: number | null = null;
    if (masterFunder) {
      try {
        masterFunderBalance = await getLamportBalance(userCtx.connection, masterFunder.pubkey);
      } catch {
        // Ignore balance read failure
      }
    }

    const mockWorker = await runtime.getMockWorker();
    const spentLamports = spentLamportsInWindow(allRequests);
    const remainingLamports =
      currentPolicy.maxSolLamportsPerDay === null
        ? null
        : Math.max(0, currentPolicy.maxSolLamportsPerDay - spentLamports);

    return c.json({
      cluster: runtime.config.SOLANA_CLUSTER,
      rpcUrl: runtime.config.publicRpcUrl,
      models: userCtx.model.describe(),
      owner: userCtx.ownerPubkey,
      ownerPinned: false,
      isAdmin,
      claimedInitialFunding: Boolean(tenant?.claimedInitialFunding),
      masterFunder: masterFunder
        ? { pubkey: masterFunder.pubkey, lamports: masterFunderBalance }
        : null,
      mockWorker: mockWorker ? { pubkey: mockWorker.pubkey } : null,
      agent: {
        agentId: runtime.config.AGENT_ID,
        pubkey: userCtx.agentPubkey,
        lamports,
        rpcError,
        explorerUrl: explorerAddressUrl(userCtx.agentPubkey, runtime.config.SOLANA_CLUSTER),
        feeReserveLamports: FEE_BUFFER_LAMPORTS,
        frozen: Boolean(tenant?.frozenAt),
        frozenAt: tenant?.frozenAt ?? null,
      },
      policy: publicPolicy(currentPolicy),
      usage: {
        spentSol24h: lamportsToSol(spentLamports),
        remainingSol24h: remainingLamports === null ? null : lamportsToSol(remainingLamports),
      },
    });
  });

  routes.post('/api/owner', async (c) => {
    const runtime = getRuntime(c);
    const body = await parseBody(c, OwnerBody);
    if (!isValidAddress(body.pubkey)) {
      return c.json({ error: 'invalid_pubkey', message: 'not a Solana address' }, 400);
    }
    await runtime.getUserContext(body.pubkey);
    return c.json({ owner: body.pubkey });
  });

  routes.post('/api/agent/claim-seed', async (c) => {
    const runtime = getRuntime(c);
    const userCtx = await resolveUserContext(c);
    const tenant = await userCtx.repos.tenants.getTenant(userCtx.ownerPubkey);
    if (tenant?.claimedInitialFunding) {
      return c.json(
        {
          error: 'already_claimed',
          message: 'Initial demo funding (0.1 SOL) has already been claimed for this agent wallet.',
        },
        409,
      );
    }

    const masterFunder = await runtime.getMasterFunder();
    if (!masterFunder) {
      return c.json(
        {
          error: 'funder_unavailable',
          message: 'Master Funder is not configured on this instance.',
        },
        503,
      );
    }

    let grantId: number | null = null;
    try {
      if (!tenant?.pendingInitialFunding) {
        const reservation = await userCtx.repos.seeds.reserve(
          userCtx.ownerPubkey,
          Date.now(),
          runtime.config.SEED_CAP_PER_DAY,
          DAY_MS,
        );
        if (!reservation.ok) {
          return c.json(
            {
              error: 'seed_cap_reached',
              message:
                'The free demo SOL for the last 24 hours has been handed out. Get Devnet SOL from https://faucet.solana.com, or try again later.',
              details: { retryAfterSeconds: reservation.retryAfterSeconds },
            },
            429,
            { 'retry-after': String(reservation.retryAfterSeconds) },
          );
        }
        grantId = reservation.grantId;
      }

      const result = await dispenseInitialSeed({
        connection: userCtx.connection,
        funder: masterFunder.keypair,
        recipientPubkey: userCtx.agentPubkey,
        amountLamports: INITIAL_SEED_LAMPORTS,
        pending: tenant?.pendingInitialFunding ?? null,
        persistPending: (pending) =>
          userCtx.repos.tenants.setPendingInitialFunding(userCtx.ownerPubkey, pending),
      });

      await userCtx.repos.tenants.setClaimedInitialFunding(userCtx.ownerPubkey, true);
      await userCtx.audit.record('agent.initial_seed_claimed', null, {
        recipient: userCtx.agentPubkey,
        amountLamports: INITIAL_SEED_LAMPORTS,
        signature: result.signature,
      });

      const lamports = await getLamportBalance(userCtx.connection, userCtx.agentPubkey);
      return c.json({ signature: result.signature, lamports, claimedInitialFunding: true });
    } catch (err) {
      if (err instanceof SeedTransferFailedError) {
        await userCtx.repos.tenants.clearPendingInitialFunding(userCtx.ownerPubkey);
      }
      const latestTenant = await userCtx.repos.tenants.getTenant(userCtx.ownerPubkey);
      if (
        grantId !== null &&
        !latestTenant?.pendingInitialFunding &&
        !latestTenant?.claimedInitialFunding
      ) {
        await userCtx.repos.seeds.release(grantId);
      }
      if (err instanceof SeedTransferOutcomeUnknownError) {
        return c.json(
          {
            error: 'claim_outcome_unknown',
            message:
              'The previous seed transfer is still being reconciled. Retry later; a second transfer will not be sent.',
          },
          409,
        );
      }
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: 'funder_failed', message }, 502);
    }
  });

  routes.put('/api/policy', async (c) => {
    const userCtx = await resolveUserContext(c);
    const body = await parseBody(c, PolicyBody);
    const current = await userCtx.getPolicy();
    const maxSolLamportsPerDay =
      body.maxSolPerDay !== undefined
        ? body.maxSolPerDay === null
          ? null
          : solToLamports(body.maxSolPerDay)
        : current.maxSolLamportsPerDay;

    const policy = await userCtx.repos.tenants.upsertPolicy(
      userCtx.ownerPubkey,
      userCtx.config.AGENT_ID,
      {
        maxSolLamportsPerTx: solToLamports(body.maxSolPerTx),
        maxSolLamportsPerDay,
        allowedRecipients: body.allowedRecipients,
        allowedMints: body.allowedMints,
        maxTokenAmountByMint: body.maxTokenAmountByMint,
      },
    );
    await userCtx.audit.record('policy.updated', null, { policy });
    return c.json({ policy: publicPolicy(policy) });
  });

  routes.post('/api/agent/freeze', async (c) => {
    const userCtx = await resolveUserContext(c);
    await expirePendingApprovals(userCtx);
    const now = new Date().toISOString();
    const freezeResult = await userCtx.repos.tenants.setFrozen(userCtx.ownerPubkey, true, now);
    if (!freezeResult.changed && freezeResult.frozen) {
      return c.json({ frozen: true, frozenAt: freezeResult.frozen.at });
    }

    await userCtx.audit.record('agent.frozen', null, { frozenAt: now });
    const pending = await userCtx.repos.requests.listPendingApprovals(userCtx.ownerPubkey);
    for (const req of pending) {
      await userCtx.repos.requests.putRequest(userCtx.ownerPubkey, {
        ...req,
        status: 'denied',
        error: agentError('AGENT_FROZEN', 'agent was frozen by owner; pending approval cancelled'),
      });
      await userCtx.audit.record('tx.blocked', req.id, { reason: 'agent_frozen' });
    }

    return c.json({ frozen: true, frozenAt: now });
  });

  routes.post('/api/agent/unfreeze', async (c) => {
    const userCtx = await resolveUserContext(c);
    const result = await userCtx.repos.tenants.setFrozen(userCtx.ownerPubkey, false);
    if (result.changed) {
      await userCtx.audit.record('agent.unfrozen', null, {
        unfrozenAt: new Date().toISOString(),
      });
    }
    return c.json({ frozen: false, frozenAt: null });
  });

  routes.post('/api/agent/airdrop', async (c) => {
    const userCtx = await resolveUserContext(c);
    const body = await parseBody(c, AirdropBody, { allowEmpty: true });
    try {
      const signature = await requestAirdrop({
        connection: userCtx.connection,
        address: userCtx.agentPubkey,
        lamports: solToLamports(body.sol),
      });
      await userCtx.audit.record('agent.airdrop', null, { sol: body.sol, signature });
      const lamports = await getLamportBalance(userCtx.connection, userCtx.agentPubkey);
      return c.json({ signature, lamports });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json(
        {
          error: 'airdrop_failed',
          message: `${message} | the devnet faucet rate-limits aggressively, fund the agent from https://faucet.solana.com instead`,
        },
        502,
      );
    }
  });

  routes.post('/api/commands', async (c) => {
    const userCtx = await resolveUserContext(c);
    const body = await parseBody(c, CommandBody);
    const request = await runCommand(userCtx, {
      prompt: body.prompt,
      idempotencyKey: body.idempotencyKey ?? null,
    });
    return c.json({ request });
  });

  routes.post('/api/agent/intents', async (c) => {
    const userCtx = await resolveUserContext(c);
    const body = await parseBody(c, AgentActionBody);
    try {
      const request = await runAction(userCtx, {
        action: body.action as AgentAction,
        idempotencyKey: body.idempotencyKey ?? null,
      });
      return c.json({ request });
    } catch (err) {
      if (err instanceof IdempotencyConflictError) {
        return c.json(
          {
            error: 'IDEMPOTENCY_CONFLICT',
            message: err.message,
            remediation: AGENT_ERROR_REMEDIATION.IDEMPOTENCY_CONFLICT,
            details: { idempotencyKey: body.idempotencyKey ?? null },
          },
          409,
        );
      }
      throw err;
    }
  });

  routes.post('/api/agent/x402/resolve', async (c) => {
    const userCtx = await resolveUserContext(c);
    const body = await parseBody(c, X402ResolveBody);
    const result = await resolveX402Payment(userCtx, body.challenge, body.resourceUrl);
    if (result.status === 'denied') {
      const status = result.code === 'AGENT_FROZEN' ? 409 : 403;
      return c.json(result, status);
    }
    if (result.status === 'pending_approval') {
      return c.json(result, 202);
    }
    return c.json(result, 200);
  });

  routes.post('/api/agent/x402/fetch', async (c) => {
    const userCtx = await resolveUserContext(c);
    const body = await parseBody(c, X402FetchBody);
    const result = await fetchWithX402(userCtx, body.url, {
      method: body.method,
      headers: body.headers,
      body: body.body,
    });
    return c.json(result, 200);
  });

  routes.get('/api/agent/history', async (c) => {
    const userCtx = await resolveUserContext(c);
    const before = c.req.query('before') || undefined;
    const rawLimit = c.req.query('limit');
    const limit = rawLimit === undefined ? 10 : Number(rawLimit);
    if (
      (before !== undefined && !SIGNATURE_RE.test(before)) ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 50
    ) {
      return c.json(
        {
          error: 'invalid_query',
          message: 'before must be a transaction signature and limit 1-50',
        },
        400,
      );
    }
    try {
      const page = await getAgentHistory(
        userCtx.connection,
        userCtx.agentPubkey,
        userCtx.config.SOLANA_CLUSTER,
        { limit, before },
      );
      return c.json(page);
    } catch (err) {
      return c.json(
        { error: 'rpc_error', message: err instanceof Error ? err.message : String(err) },
        502,
      );
    }
  });

  routes.get('/api/requests', async (c) => {
    const userCtx = await resolveUserContext(c);
    await expirePendingApprovals(userCtx);
    const requests = await userCtx.repos.requests.listRequests(
      userCtx.ownerPubkey,
      userCtx.config.MAX_REQUESTS_KEPT,
    );
    return c.json({ requests });
  });

  routes.get('/api/requests/:id', async (c) => {
    const userCtx = await resolveUserContext(c);
    await expirePendingApprovals(userCtx);
    const id = c.req.param('id');
    const request = await userCtx.repos.requests.getRequest(userCtx.ownerPubkey, id);
    if (!request) return c.json({ error: 'not_found' }, 404);
    return c.json({ request });
  });

  routes.post('/api/requests/:id/approve', async (c) => {
    const userCtx = await resolveUserContext(c);
    const id = c.req.param('id');
    const body = await parseBody(c, ApproveBody);
    try {
      const request = await approveRequest(userCtx, {
        requestId: id,
        signature: body.signature,
        signerPubkey: body.signerPubkey,
      });
      return c.json({ request });
    } catch (err) {
      if (err instanceof ApprovalError) {
        const status = err.code === 'not_found' ? 404 : 403;
        return c.json({ error: err.code, message: err.message }, status);
      }
      throw err;
    }
  });

  routes.post('/api/requests/:id/cancel', async (c) => {
    const userCtx = await resolveUserContext(c);
    const id = c.req.param('id');
    try {
      return c.json({ request: await cancelRequest(userCtx, id) });
    } catch (err) {
      if (err instanceof ApprovalError) {
        const status = err.code === 'not_found' ? 404 : 409;
        return c.json({ error: err.code, message: err.message }, status);
      }
      throw err;
    }
  });

  routes.get('/api/audit', async (c) => {
    const userCtx = await resolveUserContext(c);
    const raw = Number(c.req.query('limit') ?? 100);
    const limit = Number.isFinite(raw) ? Math.min(Math.max(raw, 1), 500) : 100;
    return c.json({ entries: await userCtx.audit.list(limit, true) });
  });

  return routes;
}
