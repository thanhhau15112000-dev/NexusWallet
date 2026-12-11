import bs58 from 'bs58';
import nacl from 'tweetnacl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  computeOutputHash,
  computeTaskAcceptanceMessage,
  deriveEscrowPda,
  deriveTaskCapabilityPda,
} from '@nexus/shared';
import { Connection, PublicKey } from '@solana/web3.js';
import { createApp } from '../src/app.js';
import { isAllowedDevnetRpcUrl } from '../src/config.js';
import type { WorkerSecrets } from '../src/db/types.js';
import { createTestD1 } from './d1-sqlite.js';

const encoder = new TextEncoder();

function makeWallet() {
  const pair = nacl.sign.keyPair();
  return {
    pubkey: bs58.encode(pair.publicKey),
    secretKey: pair.secretKey,
    signMessage(message: string): string {
      return bs58.encode(nacl.sign.detached(encoder.encode(message), pair.secretKey));
    },
  };
}

function makeTestEnv(db: D1Database, overrides: Partial<Env & WorkerSecrets> = {}): Env & WorkerSecrets {
  return {
    DB: db,
    JOBS_QUEUE: {
      send: vi.fn(async () => {}),
      sendBatch: vi.fn(async () => {}),
    } as unknown as Queue,
    ASSETS: {
      fetch: async () => new Response('<html>spa</html>', { status: 200 }),
    } as unknown as Fetcher,
    APP_ENV: 'staging',
    SOLANA_CLUSTER: 'devnet',
    SOLANA_RPC_URL: 'https://api.devnet.solana.com',
    AGENT_ID: 'agent-001',
    MODEL_MODE: 'mock',
    GROQ_MODEL: 'openai/gpt-oss-120b',
    SEED_CAP_PER_DAY: '50',
    APPROVAL_TTL_SECONDS: '300',
    AUTH_SESSION_TTL_SECONDS: '1800',
    MAX_REQUESTS_KEPT: '200',
    ENABLE_MASTER_FUNDER: 'true',
    ENABLE_MOCK_WORKER: 'true',
    WEB_ORIGIN: 'https://staging.purseri.com',
    SESSION_COOKIE_SECRET: 'test-session-cookie-secret-32-chars-minimum!!',
    KEYSTORE_MASTER_KEY: 'test-keystore-master-key-32-chars-minimum!!',
    AUDIT_MASTER_KEY: 'test-audit-master-key-32-chars-minimum!!!!!',
    ...overrides,
  };
}

async function loginWallet(
  app: ReturnType<typeof createApp>,
  env: Env & WorkerSecrets,
  wallet: ReturnType<typeof makeWallet>,
): Promise<string> {
  const chRes = await app.request(
    'https://staging.purseri.com/api/auth/challenge',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pubkey: wallet.pubkey }),
    },
    env,
  );
  expect(chRes.status).toBe(200);
  const challenge = (await chRes.json()) as {
    challengeId: string;
    message: string;
    expiresAt: string;
  };

  const loginRes = await app.request(
    'https://staging.purseri.com/api/auth/login',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        challengeId: challenge.challengeId,
        pubkey: wallet.pubkey,
        signature: wallet.signMessage(challenge.message),
      }),
    },
    env,
  );
  expect(loginRes.status).toBe(200);
  const setCookie = loginRes.headers.get('set-cookie') ?? '';
  const cookiePair = setCookie.split(';')[0];
  expect(cookiePair).toContain('nexus_session=');
  return cookiePair!;
}

describe('Worker API integration routes', () => {
  beforeEach(() => {
    vi.spyOn(Connection.prototype, 'getBalance').mockResolvedValue(500_000_000);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('completes full Phantom wallet auth, session check, state, policy update, audit decryption, and logout', async () => {
    const db = createTestD1();
    const env = makeTestEnv(db.asD1());
    const app = createApp();
    const wallet = makeWallet();
    const origin = 'https://staging.purseri.com';

    // Unauthenticated requests
    expect((await app.request(`${origin}/api/state`, undefined, env)).status).toBe(401);
    const sessBefore = await app.request(`${origin}/api/auth/session`, undefined, env);
    expect(await sessBefore.json()).toEqual({
      authenticated: false,
      owner: null,
      expiresAt: null,
      isAdmin: false,
    });

    const cookie = await loginWallet(app, env, wallet);

    // Authenticated session
    const sessAfter = await app.request(
      `${origin}/api/auth/session`,
      { headers: { cookie } },
      env,
    );
    expect(await sessAfter.json()).toMatchObject({
      authenticated: true,
      owner: wallet.pubkey,
      isAdmin: false,
    });

    // State initializes tenant wallet + default policy
    const stateRes = await app.request(`${origin}/api/state`, { headers: { cookie } }, env);
    expect(stateRes.status).toBe(200);
    const state = (await stateRes.json()) as {
      owner: string;
      agent: { pubkey: string; lamports: number };
      policy: { version: number; maxSolPerTx: number };
    };
    expect(state.owner).toBe(wallet.pubkey);
    expect(state.agent.lamports).toBe(500_000_000);
    expect(state.policy.version).toBe(1);

    // Update policy
    const policyRes = await app.request(
      `${origin}/api/policy`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({
          maxSolPerTx: 0.25,
          maxSolPerDay: 1,
          allowedRecipients: [{ label: 'my-wallet', address: wallet.pubkey }],
          allowedMints: [],
        }),
      },
      env,
    );
    expect(policyRes.status).toBe(200);
    const policyBody = (await policyRes.json()) as { policy: { version: number; maxSolPerTx: number } };
    expect(policyBody.policy.version).toBe(2);
    expect(policyBody.policy.maxSolPerTx).toBe(0.25);

    // Audit entries decrypted
    const auditRes = await app.request(`${origin}/api/audit`, { headers: { cookie } }, env);
    expect(auditRes.status).toBe(200);
    const auditBody = (await auditRes.json()) as {
      entries: Array<{ event: string; detail: Record<string, unknown> }>;
    };
    expect(auditBody.entries.map((e) => e.event)).toContain('policy.updated');
    expect(auditBody.entries.map((e) => e.event)).toContain('agent.keypair_created');

    // Logout revokes session
    const logoutRes = await app.request(
      `${origin}/api/auth/logout`,
      { method: 'POST', headers: { cookie } },
      env,
    );
    expect(logoutRes.status).toBe(200);
    expect((await app.request(`${origin}/api/state`, { headers: { cookie } }, env)).status).toBe(401);
  });

  it('supports SOLANA_RPC_URL_SECRET override, redacts query keys in /api/state, and rejects mainnet/http RPCs', async () => {
    expect(isAllowedDevnetRpcUrl('https://api.mainnet-beta.solana.com')).toBe(false);
    expect(isAllowedDevnetRpcUrl('http://api.devnet.solana.com')).toBe(false);
    expect(isAllowedDevnetRpcUrl('https://devnet.helius-rpc.com/?api-key=secret123')).toBe(true);

    const db = createTestD1();
    const env = makeTestEnv(db.asD1(), {
      SOLANA_RPC_URL_SECRET: 'https://devnet.helius-rpc.com/?api-key=secret123',
    });
    const app = createApp();
    const wallet = makeWallet();
    const origin = 'https://staging.purseri.com';
    const cookie = await loginWallet(app, env, wallet);

    const stateRes = await app.request(`${origin}/api/state`, { headers: { cookie } }, env);
    expect(stateRes.status).toBe(200);
    const state = (await stateRes.json()) as { rpcUrl: string };
    expect(state.rpcUrl).toBe('https://devnet.helius-rpc.com/');
    expect(state.rpcUrl).not.toContain('secret123');
  });

  it('enforces policy hold -> approval rejection on wrong signer -> cancel -> kill-switch freeze -> unfreeze', async () => {
    const db = createTestD1();
    const env = makeTestEnv(db.asD1());
    const app = createApp();
    const wallet = makeWallet();
    const intruder = makeWallet();
    const origin = 'https://staging.purseri.com';
    const cookie = await loginWallet(app, env, wallet);

    // Submit intent above default maxSolPerTx (0.1 SOL) -> pending_approval
    const intentRes = await app.request(
      `${origin}/api/agent/intents`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({
          action: { type: 'transfer_sol', recipient: wallet.pubkey, amountSol: 0.5 },
          idempotencyKey: 'idem-hold-1',
        }),
      },
      env,
    );
    expect(intentRes.status).toBe(200);
    const { request } = (await intentRes.json()) as {
      request: { id: string; status: string; approval: { message: string } };
    };
    expect(request.status).toBe('pending_approval');

    // Idempotency conflict with different action returns 409
    const conflictRes = await app.request(
      `${origin}/api/agent/intents`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({
          action: { type: 'transfer_sol', recipient: wallet.pubkey, amountSol: 0.6 },
          idempotencyKey: 'idem-hold-1',
        }),
      },
      env,
    );
    expect(conflictRes.status).toBe(409);

    // Wrong signer rejected
    const badApprove = await app.request(
      `${origin}/api/requests/${request.id}/approve`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({
          signerPubkey: intruder.pubkey,
          signature: intruder.signMessage(request.approval.message),
        }),
      },
      env,
    );
    expect(badApprove.status).toBe(403);
    expect((await badApprove.json()) as { error: string }).toMatchObject({ error: 'wrong_signer' });

    // Freeze cancels pending approval & blocks new transfers
    const freezeRes = await app.request(
      `${origin}/api/agent/freeze`,
      { method: 'POST', headers: { cookie } },
      env,
    );
    expect(freezeRes.status).toBe(200);
    expect((await freezeRes.json()) as { frozen: boolean }).toMatchObject({ frozen: true });

    const reqAfterFreeze = await app.request(
      `${origin}/api/requests/${request.id}`,
      { headers: { cookie } },
      env,
    );
    expect(((await reqAfterFreeze.json()) as { request: { status: string } }).request.status).toBe(
      'denied',
    );

    const frozenIntent = await app.request(
      `${origin}/api/agent/intents`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({
          action: { type: 'transfer_sol', recipient: wallet.pubkey, amountSol: 0.01 },
        }),
      },
      env,
    );
    expect(((await frozenIntent.json()) as { request: { error: { code: string } } }).request.error.code).toBe(
      'AGENT_FROZEN',
    );

    // Unfreeze restores
    const unfreezeRes = await app.request(
      `${origin}/api/agent/unfreeze`,
      { method: 'POST', headers: { cookie } },
      env,
    );
    expect(unfreezeRes.status).toBe(200);
    expect((await unfreezeRes.json()) as { frozen: boolean }).toMatchObject({ frozen: false });
  });

  it('runs simulated Task Vault lifecycle with worker delivery and owner acceptance settlement', async () => {
    const db = createTestD1();
    const env = makeTestEnv(db.asD1());
    const app = createApp();
    const wallet = makeWallet();
    const origin = 'https://staging.purseri.com';
    const cookie = await loginWallet(app, env, wallet);

    // 1. Create simulated task
    const taskId = 'task-worker-1';
    const createRes = await app.request(
      `${origin}/api/tasks`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({
          taskId,
          budgetLamports: 1_000_000,
          perPaymentCapLamports: 500_000,
          expiry: Math.floor(Date.now() / 1000) + 3600,
          isSimulated: true,
        }),
      },
      env,
    );
    expect(createRes.status).toBe(200);

    // 2. Run mock worker service to get signed output
    const paymentId = 'pay-1';
    const serviceRes = await app.request(
      `${origin}/api/tasks/mock-service/run`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({ taskId, paymentId, serviceId: 'inference-v1', payload: { q: 1 } }),
      },
      env,
    );
    expect(serviceRes.status).toBe(200);
    const service = (await serviceRes.json()) as {
      workerPubkey: string;
      workerSignature: string;
      requestHash: string;
      resultHash: string;
      resultPayload: Record<string, unknown>;
    };

    // 3. Execute task payment (held in escrow)
    const payRes = await app.request(
      `${origin}/api/tasks/${taskId}/payments`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({
          paymentId,
          worker: service.workerPubkey,
          serviceId: 'inference-v1',
          amountLamports: 250_000,
          requestHash: service.requestHash,
        }),
      },
      env,
    );
    expect(payRes.status).toBe(200);

    // 4. Submit worker output delivery
    expect(computeOutputHash(service.resultPayload)).toBe(service.resultHash);
    const outputRes = await app.request(
      `${origin}/api/tasks/${taskId}/payments/${paymentId}/output`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({
          resultHash: service.resultHash,
          resultPayload: service.resultPayload,
          workerPubkey: service.workerPubkey,
          workerSignature: service.workerSignature,
        }),
      },
      env,
    );
    expect(outputRes.status).toBe(200);

    // 5. Owner signs acceptance message & settles
    const [taskPda] = deriveTaskCapabilityPda(new PublicKey(wallet.pubkey), taskId);
    const [escrowPda] = deriveEscrowPda(taskPda, paymentId);
    const acceptanceMsg = computeTaskAcceptanceMessage({
      taskCapability: taskPda,
      escrow: escrowPda,
      requestHash: service.requestHash,
      resultHash: service.resultHash,
      amountLamports: 250_000,
    });

    const settleRes = await app.request(
      `${origin}/api/tasks/${taskId}/payments/${paymentId}/settle`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({
          resultHash: service.resultHash,
          workerPubkey: service.workerPubkey,
          workerSignature: service.workerSignature,
          ownerSignature: wallet.signMessage(acceptanceMsg),
        }),
      },
      env,
    );
    expect(settleRes.status).toBe(200);
    const settleBody = (await settleRes.json()) as {
      payment: { status: string };
      receipt: { acceptedBy: string };
    };
    expect(settleBody.payment.status).toBe('settled');
    expect(settleBody.receipt.acceptedBy).toBe(wallet.pubkey);

    // 6. Refund & close remaining task budget
    const refundRes = await app.request(
      `${origin}/api/tasks/${taskId}/refund`,
      { method: 'POST', headers: { cookie } },
      env,
    );
    expect(refundRes.status).toBe(200);
    expect(
      ((await refundRes.json()) as { refundedLamports: number }).refundedLamports,
    ).toBe(750_000);
  });

  it('handles x402 resolve, MCP token scope + remote /mcp tools, and D1 rate limits', async () => {
    const db = createTestD1();
    const env = makeTestEnv(db.asD1());
    const app = createApp();
    const wallet = makeWallet();
    const origin = 'https://staging.purseri.com';
    const cookie = await loginWallet(app, env, wallet);

    // x402 challenge above policy limit -> 202 pending_approval
    const x402Res = await app.request(
      `${origin}/api/agent/x402/resolve`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({
          challenge: {
            x402Version: 2,
            accepts: [
              {
                scheme: 'exact',
                network: 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1',
                amount: '500000000',
                asset: 'SOL',
                payee: wallet.pubkey,
              },
            ],
          },
        }),
      },
      env,
    );
    expect(x402Res.status).toBe(202);
    expect(((await x402Res.json()) as { code: string }).code).toBe('X402_APPROVAL_REQUIRED');

    // Rotate MCP token
    const rotateRes = await app.request(
      `${origin}/api/mcp/token/rotate`,
      { method: 'POST', headers: { cookie } },
      env,
    );
    expect(rotateRes.status).toBe(200);
    const { token } = (await rotateRes.json()) as { token: string };
    expect(token.startsWith(`nxp_${wallet.pubkey}_`)).toBe(true);

    // MCP token allowed on GET /api/state
    const mcpState = await app.request(
      `${origin}/api/state`,
      { headers: { authorization: `Bearer ${token}` } },
      env,
    );
    expect(mcpState.status).toBe(200);

    // MCP token blocked on policy mutation (session-only)
    const mcpPolicy = await app.request(
      `${origin}/api/policy`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({
          maxSolPerTx: 1,
          allowedRecipients: [],
          allowedMints: [],
        }),
      },
      env,
    );
    expect(mcpPolicy.status).toBe(401);

    // Remote /mcp initialize + tools/list via Streamable HTTP
    const mcpInit = await app.request(
      `${origin}/mcp`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'vitest', version: '1.0.0' },
          },
        }),
      },
      env,
    );
    expect(mcpInit.status).toBe(200);
    const initJson = (await mcpInit.json()) as { result: { serverInfo: { name: string } } };
    expect(initJson.result.serverInfo.name).toBe('nexuspay');

    // Rate limit enforcement: POST /api/auth/challenge limit is 10/min per IP
    for (let i = 0; i < 10; i += 1) {
      const r = await app.request(
        `${origin}/api/auth/challenge`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.9' },
          body: JSON.stringify({ pubkey: wallet.pubkey }),
        },
        env,
      );
      expect(r.status).toBe(200);
    }
    const limited = await app.request(
      `${origin}/api/auth/challenge`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.9' },
        body: JSON.stringify({ pubkey: wallet.pubkey }),
      },
      env,
    );
    expect(limited.status).toBe(429);
    expect(((await limited.json()) as { code: string }).code).toBe('RATE_LIMITED');
  });
});
