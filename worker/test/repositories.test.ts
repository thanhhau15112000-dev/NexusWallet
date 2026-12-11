import { describe, expect, it } from 'vitest';
import {
  defaultPolicy,
  type PaymentRequest,
  type TaskCapabilityRecord,
  type TaskPaymentRecord,
  type TaskReceiptRecord,
} from '@nexus/shared';
import { createRepositories } from '../src/db/index.js';
import { createTestD1 } from './d1-sqlite.js';

const OWNER_1 = 'GePDtss1nywz1RZcS2tvcRwKCkh8J3HdamfhWAkDrard';
const AGENT_1 = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';
const WORKER_1 = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';

function makeSealed(tagSuffix = '1') {
  return {
    version: 1,
    salt: 'c2FsdA==',
    iv: 'aXY=',
    tag: `dGFn-${tagSuffix}`,
    ciphertext: `Y2lwaGVy-${tagSuffix}`,
  };
}

function makePaymentRequest(overrides: Partial<PaymentRequest> = {}): PaymentRequest {
  const now = '2026-12-07T10:00:00.000Z';
  return {
    id: 'req-1',
    agentId: 'agent-001',
    createdAt: now,
    updatedAt: now,
    status: 'confirmed',
    prompt: 'send 0.01 SOL to my-wallet',
    idempotencyKey: null,
    intent: null,
    plan: null,
    decision: null,
    modelTrace: null,
    approval: null,
    execution: {
      signature: 'sig-1',
      explorerUrl: 'https://explorer.solana.com/tx/sig-1?cluster=devnet',
      submittedAt: now,
      confirmedAt: now,
      slot: 100,
    },
    balanceLamports: null,
    error: null,
    ...overrides,
  };
}

describe('D1 repositories', () => {
  it('creates tenant with default policy, bumps policy version, freezes, and stores MCP token hash', async () => {
    const db = createTestD1();
    const repos = createRepositories(db.asD1());

    const tenant = await repos.tenants.createTenant({
      ownerPubkey: OWNER_1,
      agentId: 'agent-001',
      agentPubkey: AGENT_1,
      keystore: makeSealed(),
    });
    expect(tenant.ownerPubkey).toBe(OWNER_1);
    expect(tenant.frozenAt).toBeNull();

    const initialPolicy = await repos.tenants.getPolicy(OWNER_1);
    expect(initialPolicy?.version).toBe(1);
    expect(initialPolicy?.allowedRecipients[0]?.address).toBe(OWNER_1);

    const base = defaultPolicy('agent-001');
    const updatedPolicy = await repos.tenants.upsertPolicy(OWNER_1, 'agent-001', {
      ...base,
      maxSolLamportsPerTx: 200_000_000,
    });
    expect(updatedPolicy.version).toBe(2);
    expect(updatedPolicy.maxSolLamportsPerTx).toBe(200_000_000);

    const freeze1 = await repos.tenants.setFrozen(OWNER_1, true, '2026-12-07T10:00:00.000Z');
    expect(freeze1.changed).toBe(true);
    const freeze2 = await repos.tenants.setFrozen(OWNER_1, true);
    expect(freeze2.changed).toBe(false);
    const unfreeze = await repos.tenants.setFrozen(OWNER_1, false);
    expect(unfreeze.changed).toBe(true);
    expect(unfreeze.frozen).toBeNull();

    expect(await repos.tenants.getMcpTokenHash(OWNER_1)).toBeNull();
    await repos.tenants.setMcpTokenHash(OWNER_1, 'abc123hash');
    expect(await repos.tenants.getMcpTokenHash(OWNER_1)).toBe('abc123hash');
    await repos.tenants.deleteMcpToken(OWNER_1);
    expect(await repos.tenants.getMcpTokenHash(OWNER_1)).toBeNull();
  });

  it('enforces idempotency, expires pending approvals, lists stale in-flight txs, and preserves load-bearing requests on prune', async () => {
    const db = createTestD1();
    const repos = createRepositories(db.asD1());
    await repos.tenants.createTenant({
      ownerPubkey: OWNER_1,
      agentId: 'agent-001',
      agentPubkey: AGENT_1,
      keystore: makeSealed(),
    });

    await repos.requests.putRequest(
      OWNER_1,
      makePaymentRequest({ id: 'req-idem-1', idempotencyKey: 'idem-key-1' }),
    );
    expect((await repos.requests.findByIdempotencyKey(OWNER_1, 'idem-key-1'))?.id).toBe(
      'req-idem-1',
    );
    await expect(
      repos.requests.putRequest(
        OWNER_1,
        makePaymentRequest({ id: 'req-idem-2', idempotencyKey: 'idem-key-1' }),
      ),
    ).rejects.toThrow(/UNIQUE/);

    // Pending approval past expiry
    await repos.requests.putRequest(
      OWNER_1,
      makePaymentRequest({
        id: 'req-exp',
        status: 'pending_approval',
        execution: null,
        approval: {
          payload: {
            requestId: 'req-exp',
            agentId: 'agent-001',
            policyVersion: 1,
            actionType: 'transfer_sol',
            recipient: OWNER_1,
            amount: 1000,
            mint: 'SOL',
            nonce: '12345678',
            expiresAt: '2026-12-07T09:00:00.000Z',
          },
          message: 'msg',
          signature: null,
          signerPubkey: null,
          signedAt: null,
          consumedAt: null,
        },
      }),
    );

    const expiredCount = await repos.requests.expirePendingApprovals('2026-12-07T10:00:00.000Z');
    expect(expiredCount).toBe(1);
    expect((await repos.requests.getRequest(OWNER_1, 'req-exp'))?.status).toBe('expired');

    // Stale in-flight with signature
    await repos.requests.putRequest(
      OWNER_1,
      makePaymentRequest({
        id: 'req-inflight',
        status: 'auto_approved',
        execution: {
          signature: 'sig-inflight',
          explorerUrl: 'https://explorer.solana.com/tx/sig-inflight?cluster=devnet',
          submittedAt: '2026-12-07T09:00:00.000Z',
          confirmedAt: '2026-12-07T09:00:00.000Z',
          slot: null,
        },
      }),
    );
    // Backdate updated_at directly in SQLite to simulate age
    db.sqlite
      .prepare(`UPDATE payment_requests SET updated_at = ? WHERE id = ?`)
      .run('2026-12-07T09:00:00.000Z', 'req-inflight');

    const stale = await repos.requests.listStaleInFlightWithSignature('2026-12-07T09:30:00.000Z');
    expect(stale).toEqual([
      { ownerPubkey: OWNER_1, requestId: 'req-inflight', txSignature: 'sig-inflight' },
    ]);

    // Prune: oldest denied request should be dropped; in-flight & recent fund-moving stay
    await repos.requests.putRequest(
      OWNER_1,
      makePaymentRequest({
        id: 'req-old-denied',
        createdAt: '2026-12-01T00:00:00.000Z',
        status: 'denied',
        execution: null,
      }),
    );
    const deleted = await repos.requests.pruneOldRequests(
      OWNER_1,
      3,
      '2026-12-06T10:00:00.000Z',
    );
    expect(deleted).toBe(1);
    expect(await repos.requests.getRequest(OWNER_1, 'req-old-denied')).toBeNull();
    expect(await repos.requests.getRequest(OWNER_1, 'req-inflight')).not.toBeNull();
  });

  it('stores Task Vault capabilities, payments with delivery, receipts with acceptance, and expires overdue tasks', async () => {
    const db = createTestD1();
    const repos = createRepositories(db.asD1());
    await repos.tenants.createTenant({
      ownerPubkey: OWNER_1,
      agentId: 'agent-001',
      agentPubkey: AGENT_1,
      keystore: makeSealed(),
    });

    const task: TaskCapabilityRecord = {
      owner: OWNER_1,
      agentSigner: AGENT_1,
      taskId: 'task-1',
      budgetLamports: 1_000_000,
      spentLamports: 0,
      perPaymentCapLamports: 500_000,
      expiry: 1700000000,
      status: 'active',
    };
    await repos.tasks.upsertTask(OWNER_1, task);
    await expect(repos.tasks.upsertTask(OWNER_1, task)).rejects.toThrow(/already exists/);

    const payment: TaskPaymentRecord = {
      taskId: 'task-1',
      paymentId: 'pay-1',
      worker: WORKER_1,
      serviceId: 'svc-1',
      amountLamports: 100_000,
      requestHash: 'a'.repeat(64),
      status: 'held',
      delivery: {
        resultHash: 'b'.repeat(64),
        resultPayload: { ok: true },
        workerSignature: 'sig-worker',
        submittedAt: '2026-12-07T10:00:00.000Z',
      },
    };
    await repos.tasks.upsertPayment(OWNER_1, payment);
    expect((await repos.tasks.getPayment(OWNER_1, 'task-1', 'pay-1'))?.delivery?.resultHash).toBe(
      'b'.repeat(64),
    );

    const receipt: TaskReceiptRecord = {
      taskId: 'task-1',
      paymentId: 'pay-1',
      worker: WORKER_1,
      serviceId: 'svc-1',
      requestHash: 'a'.repeat(64),
      resultHash: 'b'.repeat(64),
      amountLamports: 100_000,
      settledAt: 1700000100,
      acceptedBy: OWNER_1,
      ownerSignature: 'owner-sig',
    };
    await repos.tasks.upsertReceipt(OWNER_1, receipt);
    expect((await repos.tasks.getReceipt(OWNER_1, 'task-1', 'pay-1'))?.acceptedBy).toBe(OWNER_1);

    const expiredTasks = await repos.tasks.expireOverdueTasks(1700000050);
    expect(expiredTasks).toBe(1);
    expect((await repos.tasks.getTask(OWNER_1, 'task-1'))?.status).toBe('expired');
  });

  it('maintains hash-chained audit logs and detects tampering', async () => {
    const db = createTestD1();
    const repos = createRepositories(db.asD1());
    await repos.tenants.createTenant({
      ownerPubkey: OWNER_1,
      agentId: 'agent-001',
      agentPubkey: AGENT_1,
      keystore: makeSealed(),
    });

    const e1 = await repos.audit.append(OWNER_1, {
      requestId: null,
      event: 'agent.keypair_created',
      sealed: { iv: 'aXYx', tag: 'dGFnMQ==', ciphertext: 'Y3Qx' },
    });
    const e2 = await repos.audit.append(OWNER_1, {
      requestId: 'req-1',
      event: 'payment.confirmed',
      sealed: { iv: 'aXYy', tag: 'dGFnMg==', ciphertext: 'Y3Qy' },
    });

    expect(e1.seq).toBe(1);
    expect(e2.seq).toBe(2);
    expect(e2.prevHash).toBe(e1.hash);

    const ok = await repos.audit.verifyIntegrity(OWNER_1);
    expect(ok).toEqual({ valid: true, checkedCount: 2 });

    // Tamper payload in DB
    db.sqlite
      .prepare(`UPDATE audit_logs SET sealed_ciphertext = 'tampered' WHERE owner_pubkey = ? AND seq = 1`)
      .run(OWNER_1);

    const failed = await repos.audit.verifyIntegrity(OWNER_1);
    expect(failed.valid).toBe(false);
    expect(failed.compromisedSeq).toBe(1);
    expect(failed.reason).toBe('tampered_entry_hash');
  });

  it('consumes auth challenges atomically and enforces rolling seed cap', async () => {
    const db = createTestD1();
    const repos = createRepositories(db.asD1());

    await repos.sessions.createChallenge({
      challengeId: 'ch-1',
      pubkey: OWNER_1,
      message: 'login',
      expiresAt: 2000,
    });
    const first = await repos.sessions.consumeChallenge('ch-1', 1000);
    expect(first?.pubkey).toBe(OWNER_1);
    // Replay must return null
    expect(await repos.sessions.consumeChallenge('ch-1', 1000)).toBeNull();

    await repos.sessions.createSession({
      tokenHash: 'sess-1',
      ownerPubkey: OWNER_1,
      expiresAt: 1500,
      createdAt: 1000,
    });
    expect((await repos.sessions.getSession('sess-1', 1200))?.ownerPubkey).toBe(OWNER_1);
    expect(await repos.sessions.getSession('sess-1', 1600)).toBeNull();

    const pruneResult = await repos.sessions.pruneExpired(1600);
    expect(pruneResult.sessionsDeleted).toBe(1);

    // Seed ledger cap = 2
    const r1 = await repos.seeds.reserve(OWNER_1, 10_000, 2, 60_000);
    const r2 = await repos.seeds.reserve(OWNER_1, 11_000, 2, 60_000);
    const r3 = await repos.seeds.reserve(OWNER_1, 12_000, 2, 60_000);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(r3).toEqual({ ok: false, retryAfterSeconds: 58 });

    if (r1.ok) {
      await repos.seeds.release(r1.grantId);
    }
    const r4 = await repos.seeds.reserve(OWNER_1, 13_000, 2, 60_000);
    expect(r4.ok).toBe(true);
  });

  it('enforces D1 fixed-window rate limits, atomic approval transitions, and system keystores', async () => {
    const db = createTestD1();
    const repos = createRepositories(db.asD1());

    // Rate limit bucket: limit 2 in 10s
    expect(await repos.rateLimits.hit('auth|ip:1.2.3.4', 2, 10_000, 1000)).toEqual({
      allowed: true,
      retryAfterSeconds: 0,
    });
    expect(await repos.rateLimits.hit('auth|ip:1.2.3.4', 2, 10_000, 2000)).toEqual({
      allowed: true,
      retryAfterSeconds: 0,
    });
    expect(await repos.rateLimits.hit('auth|ip:1.2.3.4', 2, 10_000, 3000)).toEqual({
      allowed: false,
      retryAfterSeconds: 8,
    });
    // Resets after window passes
    expect(await repos.rateLimits.hit('auth|ip:1.2.3.4', 2, 10_000, 12_000)).toEqual({
      allowed: true,
      retryAfterSeconds: 0,
    });
    expect(await repos.rateLimits.pruneExpired(25_000)).toBe(1);

    // Ensure system keystore converges idempotently
    const sys1 = await repos.tenants.ensureSystemKeystore('master_funder', async () => ({
      publicKey: AGENT_1,
      keystore: makeSealed('sys1'),
    }));
    const sys2 = await repos.tenants.ensureSystemKeystore('master_funder', async () => ({
      publicKey: WORKER_1,
      keystore: makeSealed('sys2'),
    }));
    expect(sys2.publicKey).toBe(sys1.publicKey);

    // Ensure tenant + atomic tryMarkApproved
    const ensured1 = await repos.tenants.ensureTenant({
      ownerPubkey: OWNER_1,
      agentId: 'agent-001',
      createKeystore: async () => ({ agentPubkey: AGENT_1, keystore: makeSealed('t1') }),
    });
    expect(ensured1.created).toBe(true);
    const ensured2 = await repos.tenants.ensureTenant({
      ownerPubkey: OWNER_1,
      agentId: 'agent-001',
      createKeystore: async () => ({ agentPubkey: WORKER_1, keystore: makeSealed('t2') }),
    });
    expect(ensured2.created).toBe(false);
    expect(ensured2.tenant.agentPubkey).toBe(AGENT_1);

    const pendingReq = makePaymentRequest({
      id: 'req-atomic',
      status: 'pending_approval',
      execution: null,
    });
    await repos.requests.putRequest(OWNER_1, pendingReq);
    const approvedReq = { ...pendingReq, status: 'approved' as const };
    expect(await repos.requests.tryMarkApproved(OWNER_1, 'req-atomic', approvedReq)).toBe(true);
    expect(await repos.requests.tryMarkApproved(OWNER_1, 'req-atomic', approvedReq)).toBe(false);
  });
});
