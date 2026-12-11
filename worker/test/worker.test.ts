import { describe, expect, it, vi } from 'vitest';
import type { PaymentRequest, TaskCapabilityRecord } from '@nexus/shared';
import { createApp } from '../src/app.js';
import { handleScheduled } from '../src/cron.js';
import { createRepositories } from '../src/db/index.js';
import { handleQueue } from '../src/queue.js';
import { createTestD1 } from './d1-sqlite.js';

const OWNER_1 = 'GePDtss1nywz1RZcS2tvcRwKCkh8J3HdamfhWAkDrard';
const AGENT_1 = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';

function makeEnv(db: D1Database, sentBatches: unknown[] = []): Env {
  const queue: Queue = {
    async send(body) {
      sentBatches.push([body]);
    },
    async sendBatch(messages) {
      sentBatches.push([...messages].map((m) => m.body));
    },
  };
  return {
    DB: db,
    JOBS_QUEUE: queue,
    ASSETS: {
      fetch: async () => new Response('<html>spa</html>', { status: 200 }),
    } as unknown as Fetcher,
    APP_ENV: 'production',
    SOLANA_CLUSTER: 'devnet',
    SOLANA_RPC_URL: 'https://api.devnet.solana.com',
    AGENT_ID: 'agent-001',
    MODEL_MODE: 'auto',
    GROQ_MODEL: 'openai/gpt-oss-120b',
    SEED_CAP_PER_DAY: '50',
    APPROVAL_TTL_SECONDS: '300',
    AUTH_SESSION_TTL_SECONDS: '1800',
    MAX_REQUESTS_KEPT: '200',
    ENABLE_MASTER_FUNDER: 'true',
    ENABLE_MOCK_WORKER: 'false',
    WEB_ORIGIN: 'https://purseri.com',
  };
}

const dummyCtx = {
  waitUntil: vi.fn(),
  passThroughOnException: vi.fn(),
  props: {},
} as unknown as ExecutionContext;

describe('Worker fetch, cron, and queue handlers', () => {
  it('responds 200 on /health and /api/health, 404 on unknown /api routes', async () => {
    const db = createTestD1();
    const env = makeEnv(db.asD1());
    const app = createApp();

    const r1 = await app.request('/health', undefined, env, dummyCtx);
    expect(r1.status).toBe(200);
    expect(await r1.json()).toEqual({
      ok: true,
      status: 'ok',
      service: 'purseri-api',
      env: 'production',
      agentId: 'agent-001',
      cluster: 'devnet',
      authRequired: true,
      models: {
        stage1: 'mock:deterministic',
        stage2: 'mock:deterministic',
        mode: 'auto',
      },
      commit: null,
      db: 'ok',
    });

    const r2 = await app.request('/api/health', undefined, env, dummyCtx);
    expect(r2.status).toBe(200);

    const r3 = await app.request('/api/does-not-exist', undefined, env, dummyCtx);
    expect(r3.status).toBe(401);
    expect(await r3.json()).toEqual({ error: 'authentication_required' });

    const r4 = await app.request('/dashboard', undefined, env, dummyCtx);
    expect(r4.status).toBe(200);
    expect(await r4.text()).toContain('<html>spa</html>');
  });

  it('expires overdue state and enqueues tx.reconcile jobs on cron', async () => {
    const db = createTestD1();
    const repos = createRepositories(db.asD1());
    await repos.tenants.createTenant({
      ownerPubkey: OWNER_1,
      agentId: 'agent-001',
      agentPubkey: AGENT_1,
      keystore: {
        version: 1,
        salt: 'c2FsdA==',
        iv: 'aXY=',
        tag: 'dGFn',
        ciphertext: 'Y2lwaGVy',
      },
    });

    const nowMs = Date.parse('2026-12-07T12:00:00.000Z');
    const pendingReq: PaymentRequest = {
      id: 'req-pending',
      agentId: 'agent-001',
      createdAt: '2026-12-07T11:00:00.000Z',
      updatedAt: '2026-12-07T11:00:00.000Z',
      status: 'pending_approval',
      prompt: 'pay',
      idempotencyKey: null,
      intent: null,
      plan: null,
      decision: null,
      modelTrace: null,
      approval: {
        payload: {
          requestId: 'req-pending',
          agentId: 'agent-001',
          policyVersion: 1,
          actionType: 'transfer_sol',
          recipient: OWNER_1,
          amount: 1000,
          mint: 'SOL',
          nonce: '12345678',
          expiresAt: '2026-12-07T11:30:00.000Z',
        },
        message: 'msg',
        signature: null,
        signerPubkey: null,
        signedAt: null,
        consumedAt: null,
      },
      execution: null,
      balanceLamports: null,
      error: null,
    };
    await repos.requests.putRequest(OWNER_1, pendingReq);

    const staleInFlight: PaymentRequest = {
      ...pendingReq,
      id: 'req-stale',
      status: 'approved',
      approval: null,
      execution: {
        signature: 'sig-stale',
        explorerUrl: 'https://explorer.solana.com/tx/sig-stale?cluster=devnet',
        submittedAt: '2026-12-07T11:00:00.000Z',
        confirmedAt: '2026-12-07T11:00:00.000Z',
        slot: null,
      },
    };
    await repos.requests.putRequest(OWNER_1, staleInFlight);
    db.sqlite
      .prepare(`UPDATE payment_requests SET updated_at = ? WHERE id = ?`)
      .run('2026-12-07T11:00:00.000Z', 'req-stale');

    await repos.sessions.createSession({
      tokenHash: 'expired-sess',
      ownerPubkey: OWNER_1,
      expiresAt: nowMs - 1000,
      createdAt: nowMs - 5000,
    });

    const overdueTask: TaskCapabilityRecord = {
      owner: OWNER_1,
      agentSigner: AGENT_1,
      taskId: 'task-overdue',
      budgetLamports: 100_000,
      spentLamports: 0,
      perPaymentCapLamports: 50_000,
      expiry: Math.floor(nowMs / 1000) - 60,
      status: 'active',
    };
    await repos.tasks.upsertTask(OWNER_1, overdueTask);

    const sentBatches: unknown[] = [];
    const env = makeEnv(db.asD1(), sentBatches);
    const summary = await handleScheduled(
      { cron: '*/5 * * * *', scheduledTime: nowMs, noRetry: vi.fn() },
      env,
      dummyCtx,
    );

    expect(summary).toEqual({
      expiredApprovals: 1,
      prunedChallenges: 0,
      prunedSessions: 1,
      expiredTasks: 1,
      prunedSeeds: 0,
      prunedRateLimits: 0,
      enqueuedReconciliations: 1,
    });
    expect(sentBatches).toHaveLength(1);
    expect(sentBatches[0]).toEqual([
      {
        type: 'tx.reconcile',
        ownerPubkey: OWNER_1,
        requestId: 'req-stale',
        txSignature: 'sig-stale',
        enqueuedAt: '2026-12-07T12:00:00.000Z',
      },
    ]);
  });

  it('acks valid jobs and invalid payloads, and retries on transient DB errors', async () => {
    const db = createTestD1();
    const repos = createRepositories(db.asD1());
    await repos.tenants.createTenant({
      ownerPubkey: OWNER_1,
      agentId: 'agent-001',
      agentPubkey: AGENT_1,
      keystore: {
        version: 1,
        salt: 'c2FsdA==',
        iv: 'aXY=',
        tag: 'dGFn',
        ciphertext: 'Y2lwaGVy',
      },
    });
    await repos.audit.append(OWNER_1, {
      requestId: null,
      event: 'test.event',
      sealed: { iv: 'aXY=', tag: 'dGFn', ciphertext: 'Y3Q=' },
    });

    const env = makeEnv(db.asD1());
    const ack1 = vi.fn();
    const retry1 = vi.fn();
    const ack2 = vi.fn();
    const retry2 = vi.fn();

    const batch = {
      queue: 'purseri-jobs',
      ackAll: vi.fn(),
      retryAll: vi.fn(),
      messages: [
        {
          id: 'm1',
          timestamp: new Date(),
          attempts: 1,
          body: {
            type: 'audit.verify',
            ownerPubkey: OWNER_1,
            enqueuedAt: '2026-12-07T12:00:00.000Z',
          },
          ack: ack1,
          retry: retry1,
        },
        {
          id: 'm2',
          timestamp: new Date(),
          attempts: 1,
          body: { type: 'unknown.poison' },
          ack: ack2,
          retry: retry2,
        },
      ],
    } as unknown as MessageBatch<unknown>;

    await handleQueue(batch, env, dummyCtx);
    expect(ack1).toHaveBeenCalledTimes(1);
    expect(retry1).not.toHaveBeenCalled();
    expect(ack2).toHaveBeenCalledTimes(1);
    expect(retry2).not.toHaveBeenCalled();

    // Transient DB error should call retry
    const brokenDb = {
      prepare() {
        throw new Error('D1 temporarily unavailable');
      },
    } as unknown as D1Database;
    const ack3 = vi.fn();
    const retry3 = vi.fn();
    await handleQueue(
      {
        queue: 'purseri-jobs',
        ackAll: vi.fn(),
        retryAll: vi.fn(),
        messages: [
          {
            id: 'm3',
            timestamp: new Date(),
            attempts: 1,
            body: {
              type: 'tx.reconcile',
              ownerPubkey: OWNER_1,
              requestId: 'req-1',
              txSignature: 'sig-1',
              enqueuedAt: '2026-12-07T12:00:00.000Z',
            },
            ack: ack3,
            retry: retry3,
          },
        ],
      } as unknown as MessageBatch<unknown>,
      makeEnv(brokenDb),
      dummyCtx,
    );
    expect(ack3).not.toHaveBeenCalled();
    expect(retry3).toHaveBeenCalledTimes(1);
  });
});
