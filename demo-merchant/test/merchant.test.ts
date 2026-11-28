import bs58 from 'bs58';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LANDING_RECHECK_DELAYS_MS, handleRequest, resetFeePayerCache, signaturesInTransaction, type Env } from '../src/index.js';

const BASE_ENV: Env = {
  MERCHANT_WALLET: '6VPd7LHbx96D2QiSsAo5JrEdRQUdW1PGk3bUNYhVECAz',
  USDC_MINT: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU',
  SOLANA_RPC_URL: 'https://api.devnet.solana.com',
};
const DEVNET = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
const FEE_PAYER = 'CKPKJWNdJEqa81x7CkZ14BVPiY6y16Sxs7owznqtWYp5';

function decode(header: string | null): any {
  return JSON.parse(atob(header!));
}

/** Facilitator stub: `/supported` lists devnet; verify and settle answer as given and record their bodies. */
function facilitator(answers: { verify?: unknown; settle?: unknown } = {}) {
  const calls: Record<string, any> = {};
  const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const path = String(url).split('/').pop()!;
    if (path === 'supported') {
      return new Response(JSON.stringify({ kinds: [{ x402Version: 2, scheme: 'exact', network: DEVNET, extra: { feePayer: FEE_PAYER } }] }));
    }
    calls[path] = JSON.parse(String(init?.body));
    if (path === 'verify') return new Response(JSON.stringify(answers.verify ?? { isValid: true, payer: 'AgentWallet111' }));
    if (path === 'settle') {
      return new Response(
        JSON.stringify(answers.settle ?? { success: true, transaction: '5xSettledSig111', network: DEVNET, payer: 'AgentWallet111' }),
      );
    }
    throw new Error(`unexpected fetch ${String(url)}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return calls;
}

const paymentHeader = btoa(JSON.stringify({ x402Version: 2, accepted: {}, payload: { transaction: 'BASE64_TX' } }));

afterEach(() => {
  resetFeePayerCache();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('demo-merchant x402 Worker', () => {
  it('answers 402 with a v2 challenge in PAYMENT-REQUIRED, priced per item, naming the facilitator fee payer', async () => {
    facilitator();
    const r1 = await handleRequest(new Request('https://merchant.example.com/items/coffee'), BASE_ENV);
    expect(r1.status).toBe(402);
    const c1 = decode(r1.headers.get('PAYMENT-REQUIRED'));
    expect(c1.x402Version).toBe(2);
    expect(c1.resource.url).toBe('https://merchant.example.com/items/coffee');
    expect(c1.accepts[0]).toEqual({
      scheme: 'exact',
      network: DEVNET,
      amount: '10000',
      asset: BASE_ENV.USDC_MINT,
      payTo: BASE_ENV.MERCHANT_WALLET,
      maxTimeoutSeconds: 60,
      extra: { feePayer: FEE_PAYER },
    });

    const r2 = await handleRequest(new Request('https://merchant.example.com/items/report'), BASE_ENV);
    expect(decode(r2.headers.get('PAYMENT-REQUIRED')).accepts[0].amount).toBe('2500000');
  });

  it('verifies then settles against its own requirements and returns 200 with PAYMENT-RESPONSE', async () => {
    const calls = facilitator();
    const res = await handleRequest(
      new Request('https://merchant.example.com/items/coffee', { headers: { 'PAYMENT-SIGNATURE': paymentHeader } }),
      BASE_ENV,
    );

    expect(res.status).toBe(200);
    expect(decode(res.headers.get('PAYMENT-RESPONSE'))).toEqual({
      success: true,
      transaction: '5xSettledSig111',
      network: DEVNET,
      payer: 'AgentWallet111',
    });
    // The client sent an empty `accepted`; the merchant still sends its own requirements.
    expect(calls.verify.x402Version).toBe(2);
    expect(calls.verify.paymentRequirements.amount).toBe('10000');
    expect(calls.settle.paymentRequirements.payTo).toBe(BASE_ENV.MERCHANT_WALLET);
    expect(calls.settle.paymentPayload.payload.transaction).toBe('BASE64_TX');
    const data = (await res.json()) as { ok: boolean; item: string };
    expect(data.ok).toBe(true);
    expect(data.item).toBe('coffee');
  });

  it('times out verify but never aborts settle, which may already be landing on chain', async () => {
    facilitator();
    const fetchMock = vi.mocked(globalThis.fetch);
    const res = await handleRequest(
      new Request('https://merchant.example.com/items/coffee', { headers: { 'PAYMENT-SIGNATURE': paymentHeader } }),
      BASE_ENV,
    );
    expect(res.status).toBe(200);
    const initFor = (path: string) => fetchMock.mock.calls.find(([url]) => String(url).endsWith(`/${path}`))?.[1];
    expect(initFor('verify')?.signal).toBeInstanceOf(AbortSignal);
    expect(initFor('settle')?.signal).toBeUndefined();
  });

  it('returns 402 without settling when verification fails', async () => {
    const calls = facilitator({ verify: { isValid: false, invalidReason: 'invalid_exact_svm_payload_amount' } });
    const res = await handleRequest(
      new Request('https://merchant.example.com/items/coffee', { headers: { 'PAYMENT-SIGNATURE': paymentHeader } }),
      BASE_ENV,
    );
    expect(res.status).toBe(402);
    expect(res.headers.get('PAYMENT-RESPONSE')).toBeNull();
    expect(((await res.json()) as { error: string }).error).toBe('invalid_exact_svm_payload_amount');
    expect(calls.settle).toBeUndefined();
  });

  it('returns 402 with the facilitator answer when settlement fails', async () => {
    facilitator({ settle: { success: false, errorReason: 'insufficient_funds', errorMessage: 'User has 0, but requires 10000' } });
    const res = await handleRequest(
      new Request('https://merchant.example.com/items/coffee', { headers: { 'PAYMENT-SIGNATURE': paymentHeader } }),
      BASE_ENV,
    );
    expect(res.status).toBe(402);
    expect(res.headers.get('PAYMENT-RESPONSE')).toBeNull();
    const body = (await res.json()) as { error: string; settlement: { errorReason: string } };
    expect(body.error).toContain('10000');
    expect(body.settlement.errorReason).toBe('insufficient_funds');
  });

  describe('when the facilitator reports a failed settle', () => {
    const AGENT_SIG_BYTES = new Uint8Array(64).fill(7);
    const AGENT_SIG = bs58.encode(AGENT_SIG_BYTES);
    // Fee payer slot still empty, agent slot signed, then a stand-in message.
    const signedTx = btoa(String.fromCharCode(2, ...new Uint8Array(64), ...AGENT_SIG_BYTES, 1, 2, 3));
    const signedHeader = btoa(JSON.stringify({ x402Version: 2, accepted: {}, payload: { transaction: signedTx } }));
    const LANDED_TX = '5xLandedByFacilitator111';

    /** Facilitator says settle failed; the RPC shows `landed` on the merchant ATA. */
    function failedSettleWithChain(landed: { blockTime: number; signatures: string[] } | null) {
      const rpcMethods: string[] = [];
      const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const target = String(url);
        if (target === BASE_ENV.SOLANA_RPC_URL) {
          const { method } = JSON.parse(String(init?.body));
          rpcMethods.push(method);
          if (method === 'getTokenAccountsByOwner') return Response.json({ result: { value: [{ pubkey: 'MerchantUsdcAta111' }] } });
          if (method === 'getSignaturesForAddress') {
            return Response.json({
              result: landed ? [{ signature: LANDED_TX, slot: 1, blockTime: landed.blockTime, confirmationStatus: 'confirmed', err: null }] : [],
            });
          }
          if (method === 'getTransaction') {
            return Response.json({ result: { transaction: { signatures: landed!.signatures }, meta: { err: null } } });
          }
        }
        const path = target.split('/').pop()!;
        if (path === 'supported') {
          return Response.json({ kinds: [{ x402Version: 2, scheme: 'exact', network: DEVNET, extra: { feePayer: FEE_PAYER } }] });
        }
        if (path === 'verify') return Response.json({ isValid: true, payer: 'AgentWallet111' });
        if (path === 'settle') return Response.json({ success: false, errorReason: 'transaction_confirmation_timeout' });
        throw new Error(`unexpected fetch ${target}`);
      });
      vi.stubGlobal('fetch', fetchMock);
      return rpcMethods;
    }

    const buy = () =>
      handleRequest(new Request('https://merchant.example.com/items/coffee', { headers: { 'PAYMENT-SIGNATURE': signedHeader } }), BASE_ENV);

    it('reads the signatures already in a wire-format transaction', () => {
      expect(signaturesInTransaction(signedTx)).toEqual([AGENT_SIG]);
      expect(signaturesInTransaction('not base64!')).toEqual([]);
      expect(signaturesInTransaction(btoa(String.fromCharCode(1, 9)))).toEqual([]);
    });

    it('delivers the resource when the payment landed during the request anyway', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      failedSettleWithChain({ blockTime: Math.floor(Date.now() / 1000), signatures: ['FeePayerSig', AGENT_SIG] });
      const res = await buy();
      expect(res.status).toBe(200);
      expect(decode(res.headers.get('PAYMENT-RESPONSE'))).toEqual({
        success: true,
        transaction: LANDED_TX,
        network: DEVNET,
        payer: 'AgentWallet111',
      });
    });

    it('answers 402 when only an older transaction carries the signature, so a redeemed payment cannot be replayed', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout'] });
      vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const rpcMethods = failedSettleWithChain({ blockTime: Math.floor(Date.now() / 1000) - 600, signatures: ['FeePayerSig', AGENT_SIG] });
        const pending = buy();
        await vi.advanceTimersByTimeAsync(LANDING_RECHECK_DELAYS_MS.reduce((a, b) => a + b, 0));
        const res = await pending;
        expect(res.status).toBe(402);
        expect(((await res.json()) as { settlement: { errorReason: string } }).settlement.errorReason).toBe('transaction_confirmation_timeout');
        expect(rpcMethods.filter((m) => m === 'getSignaturesForAddress')).toHaveLength(LANDING_RECHECK_DELAYS_MS.length);
        expect(rpcMethods).not.toContain('getTransaction');
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('renders HTML catalog and recent payments from merchant USDC ATA on GET /', async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const rpc = JSON.parse(String(init?.body));
      if (rpc.method === 'getTokenAccountsByOwner') {
        return new Response(JSON.stringify({ result: { value: [{ pubkey: 'MerchantUsdcAta111' }] } }), { status: 200 });
      }
      if (rpc.method === 'getSignaturesForAddress') {
        return new Response(
          JSON.stringify({
            result: [
              {
                signature: '5xConfirmedTxSig1234567890abcdef',
                slot: 420001,
                blockTime: 1732612800,
                confirmationStatus: 'confirmed',
                err: null,
              },
            ],
          }),
          { status: 200 },
        );
      }
      throw new Error('unexpected rpc call');
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await handleRequest(new Request('https://merchant.example.com/'), BASE_ENV);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    const html = await res.text();
    expect(html).toContain('Devnet Espresso');
    expect(html).toContain('Deep Research Report');
    expect(html).toContain('5xConfirmedTxSig1234567890abcdef');
  });

  it('says the payments could not be read instead of guessing when the RPC fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { message: 'blocked' } }), { status: 403 })));
    const html = await (await handleRequest(new Request('https://merchant.example.com/'), BASE_ENV)).text();
    expect(html).toContain('Could not read transactions from Devnet.');
    expect(html).not.toContain('No payments yet.');
  });

  it('shows no payments when the merchant has no USDC account yet', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ result: { value: [] } }), { status: 200 })));
    const html = await (await handleRequest(new Request('https://merchant.example.com/'), BASE_ENV)).text();
    expect(html).toContain('No payments yet.');
  });

  it('caches facilitator feePayer across requests to the same facilitator', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({ kinds: [{ x402Version: 2, scheme: 'exact', network: DEVNET, extra: { feePayer: FEE_PAYER } }] }),
        { status: 200 },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const first = await handleRequest(new Request('https://merchant.example.com/items/coffee'), BASE_ENV);
    const second = await handleRequest(new Request('https://merchant.example.com/items/coffee'), BASE_ENV);

    expect(first.status).toBe(402);
    expect(second.status).toBe(402);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(decode(second.headers.get('PAYMENT-REQUIRED')).accepts[0].extra.feePayer).toBe(FEE_PAYER);
  });

  it('does not cache failed facilitator /supported lookups', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('upstream error', { status: 500 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ kinds: [{ x402Version: 2, scheme: 'exact', network: DEVNET, extra: { feePayer: FEE_PAYER } }] }),
          { status: 200 },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);

    const first = await handleRequest(new Request('https://merchant.example.com/items/coffee'), BASE_ENV);
    const second = await handleRequest(new Request('https://merchant.example.com/items/coffee'), BASE_ENV);

    expect(first.status).toBe(502);
    expect(second.status).toBe(402);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
