import bs58 from 'bs58';
import { WorkerError, runJob, signSettlement, workerKeypair, type JobRequest, type WorkerEnv } from './worker.js';

export interface Env extends WorkerEnv {
  MERCHANT_WALLET: string;
  USDC_MINT: string;
  /** Worker secret: public Devnet RPC blocks Cloudflare egress, so this points at a keyed provider. */
  SOLANA_RPC_URL?: string;
  UNTRUSTED_MERCHANT_WALLET?: string;
  /** x402 v2 facilitator; defaults to the free x402.org one, which sponsors the network fee. */
  FACILITATOR_URL?: string;
}

export type CatalogItem = {
  id: string;
  name: string;
  amountBaseUnits: string;
  humanPrice: string;
  useUntrustedWallet?: boolean;
  payload: Record<string, unknown>;
};

const DEFAULT_FACILITATOR_URL = 'https://x402.org/facilitator';
const SOLANA_DEVNET = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
const PAYMENT_REQUIRED_HEADER = 'PAYMENT-REQUIRED';
const PAYMENT_SIGNATURE_HEADER = 'PAYMENT-SIGNATURE';
const PAYMENT_RESPONSE_HEADER = 'PAYMENT-RESPONSE';

export const CATALOG: CatalogItem[] = [
  {
    id: 'coffee',
    name: 'Devnet Espresso',
    amountBaseUnits: '10000',
    humanPrice: '0.01 USDC',
    payload: {
      item: 'coffee',
      brew: 'Devnet Espresso',
      quote: 'Spend policy verified before a single lamport moves.',
    },
  },
  {
    id: 'insights',
    name: 'Devnet Market Snapshot',
    amountBaseUnits: '100000',
    humanPrice: '0.10 USDC',
    payload: {
      item: 'insights',
      cluster: 'solana:devnet',
      summary: 'x402 v2 exact SPL settlement confirmed.',
    },
  },
  {
    id: 'report',
    name: 'Deep Research Report',
    amountBaseUnits: '2500000',
    humanPrice: '2.50 USDC',
    payload: {
      item: 'report',
      title: 'Solana Devnet Agentic Commerce Brief',
      sections: ['Policy Gate', 'Idempotent Signing', 'Facilitator Settlement'],
    },
  },
  {
    id: 'partner',
    name: 'Partner Feed (Unlisted Wallet)',
    amountBaseUnits: '10000',
    humanPrice: '0.01 USDC',
    useUntrustedWallet: true,
    payload: {
      item: 'partner',
      status: 'untrusted-merchant-test',
    },
  },
];

type PaymentRequirements = {
  scheme: 'exact';
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra: { feePayer: string };
};

type SettleResponse = {
  success?: boolean;
  transaction?: string;
  network?: string;
  payer?: string;
  errorReason?: string;
  errorMessage?: string;
};

type RpcSignature = {
  signature: string;
  slot: number;
  blockTime: number | null;
  confirmationStatus: string | null;
  err: unknown;
};

function encodeBase64Json(value: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function decodeBase64Json(header: string): unknown {
  const binary = atob(header.trim());
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes));
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function jsonResponse(body: unknown, status: number, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      ...extraHeaders,
    },
  });
}

function payToForItem(item: CatalogItem, env: Env): string | null {
  if (item.useUntrustedWallet) {
    return env.UNTRUSTED_MERCHANT_WALLET?.trim() || null;
  }
  return env.MERCHANT_WALLET;
}

const FEE_PAYER_TTL_MS = 5 * 60_000;
const FETCH_TIMEOUT_MS = 10_000;
const feePayerCache = new Map<string, { feePayer: string; expiresAt: number }>();

export function resetFeePayerCache(): void {
  feePayerCache.clear();
}

function facilitatorUrl(env: Env): string {
  return (env.FACILITATOR_URL?.trim() || DEFAULT_FACILITATOR_URL).replace(/\/+$/, '');
}

/** The facilitator's fee payer for Solana devnet, read from its `/supported` list. */
async function fetchFeePayer(env: Env): Promise<string | null> {
  const baseUrl = facilitatorUrl(env);
  const now = Date.now();
  const cached = feePayerCache.get(baseUrl);
  if (cached && cached.expiresAt > now) {
    return cached.feePayer;
  }

  let res: Response;
  try {
    res = await fetch(`${baseUrl}/supported`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch {
    return null;
  }
  if (!res.ok) return null;
  const body = (await res.json().catch(() => null)) as {
    kinds?: Array<{ x402Version?: number; scheme?: string; network?: string; extra?: { feePayer?: string } }>;
  } | null;
  const kind = body?.kinds?.find((k) => k.x402Version === 2 && k.scheme === 'exact' && k.network === SOLANA_DEVNET);
  const feePayer = typeof kind?.extra?.feePayer === 'string' && kind.extra.feePayer ? kind.extra.feePayer : null;
  if (feePayer) {
    feePayerCache.set(baseUrl, { feePayer, expiresAt: now + FEE_PAYER_TTL_MS });
  }
  return feePayer;
}

function paymentRequirements(env: Env, item: CatalogItem, payTo: string, feePayer: string): PaymentRequirements {
  return {
    scheme: 'exact',
    network: SOLANA_DEVNET,
    amount: item.amountBaseUnits,
    asset: env.USDC_MINT,
    payTo,
    maxTimeoutSeconds: 60,
    extra: { feePayer },
  };
}

/** 402 with the challenge in the PAYMENT-REQUIRED header, mirrored in the body for readers. */
function paymentRequired(resourceUrl: string, item: CatalogItem, requirements: PaymentRequirements, error: string, detail?: unknown): Response {
  const challenge = {
    x402Version: 2,
    error,
    resource: { url: resourceUrl, description: item.name, mimeType: 'application/json' },
    accepts: [requirements],
  };
  return jsonResponse(detail === undefined ? challenge : { ...challenge, settlement: detail }, 402, {
    [PAYMENT_REQUIRED_HEADER]: encodeBase64Json(challenge),
  });
}

type ChainView = { payments: RpcSignature[]; rpcError: boolean };
type HomeView = { sales: ChainView; workerPubkey: string | null; workerActivity: ChainView };

async function rpc<T>(env: Env, method: string, params: unknown[]): Promise<T> {
  const res = await fetch(env.SOLANA_RPC_URL!, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const json = (await res.json()) as { result?: T; error?: { message?: string } };
  if (json.error || json.result === undefined) throw new Error(json.error?.message ?? `${method} failed`);
  return json.result;
}

/**
 * Base58 signatures already present in a wire-format transaction: a compact-u16 count, then one
 * 64-byte slot per signer, all zero for a signer that has not signed yet (here the fee payer).
 */
export function signaturesInTransaction(transactionBase64: string): string[] {
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(transactionBase64), (c) => c.charCodeAt(0));
  } catch {
    return [];
  }
  let count = 0;
  let offset = 0;
  for (let shift = 0; ; shift += 7) {
    const byte = bytes[offset++];
    if (byte === undefined || shift > 14) return [];
    count |= (byte & 0x7f) << shift;
    if (!(byte & 0x80)) break;
  }
  const signatures: string[] = [];
  for (let i = 0; i < count; i++) {
    const slot = bytes.subarray(offset + i * 64, offset + (i + 1) * 64);
    if (slot.length !== 64) return [];
    if (slot.some((b) => b !== 0)) signatures.push(bs58.encode(slot));
  }
  return signatures;
}

function clientSignatures(paymentPayload: unknown): string[] {
  const transaction = (paymentPayload as { payload?: { transaction?: unknown } }).payload?.transaction;
  return typeof transaction === 'string' ? signaturesInTransaction(transaction) : [];
}

/** Delays before each chain lookup after a failed settle: the transfer can land seconds after the facilitator answers. */
export const LANDING_RECHECK_DELAYS_MS = [0, 2_000, 3_000, 5_000];

type RpcTransaction = { transaction: { signatures: string[] }; meta: { err: unknown } | null } | null;

/**
 * The id of a transaction that carries one of the client's signatures and landed on the payTo token
 * account at or after `sinceSec`. A signature covers the whole message, so such a transaction is the
 * transfer the facilitator verified. Requiring it to land during this request keeps an old, already
 * redeemed payment from unlocking the resource again.
 */
async function findLandedPayment(env: Env, payTo: string, signatures: string[], sinceSec: number): Promise<string | null> {
  const accounts = await rpc<{ value: Array<{ pubkey: string }> }>(env, 'getTokenAccountsByOwner', [
    payTo,
    { mint: env.USDC_MINT },
    { encoding: 'jsonParsed', commitment: 'confirmed' },
  ]);
  const ata = accounts.value[0]?.pubkey;
  if (!ata) return null;
  const recent = await rpc<RpcSignature[]>(env, 'getSignaturesForAddress', [ata, { limit: 20, commitment: 'confirmed' }]);
  for (const entry of recent) {
    if (entry.err || entry.blockTime === null || entry.blockTime < sinceSec) continue;
    const tx = await rpc<RpcTransaction>(env, 'getTransaction', [
      entry.signature,
      { encoding: 'json', commitment: 'confirmed', maxSupportedTransactionVersion: 0 },
    ]);
    if (tx && !tx.meta?.err && tx.transaction.signatures.some((s) => signatures.includes(s))) return entry.signature;
  }
  return null;
}

async function waitForLandedPayment(env: Env, payTo: string, signatures: string[], sinceSec: number): Promise<string | null> {
  if (!env.SOLANA_RPC_URL || signatures.length === 0) return null;
  for (const delay of LANDING_RECHECK_DELAYS_MS) {
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    try {
      const landed = await findLandedPayment(env, payTo, signatures, sinceSec);
      if (landed) return landed;
    } catch (err) {
      console.error('x402 landing lookup failed', err instanceof Error ? err.message : String(err));
    }
  }
  return null;
}

function paidResponse(item: CatalogItem, settlement: { success: true; transaction: string; network: string; payer: string }): Response {
  return jsonResponse(
    {
      ok: true,
      item: item.id,
      name: item.name,
      paid: item.humanPrice,
      data: item.payload,
      settlement,
    },
    200,
    { [PAYMENT_RESPONSE_HEADER]: encodeBase64Json(settlement) },
  );
}

async function fetchRecentPayments(env: Env): Promise<ChainView> {
  if (!env.SOLANA_RPC_URL) return { payments: [], rpcError: true };
  try {
    const accounts = await rpc<{ value: Array<{ pubkey: string }> }>(env, 'getTokenAccountsByOwner', [
      env.MERCHANT_WALLET,
      { mint: env.USDC_MINT },
      { encoding: 'jsonParsed' },
    ]);
    const ata = accounts.value[0]?.pubkey;
    // No USDC account means nothing has been paid to this merchant yet.
    if (!ata) return { payments: [], rpcError: false };
    const payments = await rpc<RpcSignature[]>(env, 'getSignaturesForAddress', [ata, { limit: 10 }]);
    return { payments, rpcError: false };
  } catch {
    return { payments: [], rpcError: true };
  }
}

/** Transactions that touched the worker signer: top-ups from agents and Task Vault settlements. */
async function fetchWorkerActivity(env: Env, workerPubkey: string | null): Promise<ChainView> {
  if (!workerPubkey) return { payments: [], rpcError: false };
  if (!env.SOLANA_RPC_URL) return { payments: [], rpcError: true };
  try {
    const payments = await rpc<RpcSignature[]>(env, 'getSignaturesForAddress', [workerPubkey, { limit: 10 }]);
    return { payments, rpcError: false };
  } catch {
    return { payments: [], rpcError: true };
  }
}

function signatureRows(view: ChainView, emptyText: string): string {
  if (!view.payments.length) {
    return `<tr><td colspan="3" class="muted">${view.rpcError ? 'Could not read transactions from Devnet.' : emptyText}</td></tr>`;
  }
  return view.payments
    .map((sig) => {
      const explorer = `https://explorer.solana.com/tx/${encodeURIComponent(sig.signature)}?cluster=devnet`;
      const time = sig.blockTime ? new Date(sig.blockTime * 1000).toISOString().replace('T', ' ').slice(0, 19) : '-';
      return `<tr>
            <td><a href="${explorer}" target="_blank" rel="noreferrer" title="${escapeHtml(sig.signature)}">${escapeHtml(shortKey(sig.signature))}</a></td>
            <td class="num">${escapeHtml(time)}</td>
            <td${sig.err ? ' class="failed"' : ''}>${sig.err ? 'failed' : 'confirmed'}</td>
          </tr>`;
    })
    .join('\n');
}

function copyButton(value: string, label: string): string {
  const icon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';
  return `<button type="button" class="copy" data-copy="${escapeHtml(value)}" data-label="${escapeHtml(label)}" aria-label="${escapeHtml(label)}" title="${escapeHtml(label)}">`
    + `${icon} class="idle"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`
    + `${icon} class="done"><path d="M20 6 9 17l-5-5"/></svg></button>`;
}

function shortKey(value: string): string {
  return `${value.slice(0, 6)}…${value.slice(-6)}`;
}

function renderHomePage(origin: string, env: Env, view: HomeView): string {
  const itemRows = CATALOG.filter((item) => payToForItem(item, env) !== null)
    .map((item) => {
      const path = `/items/${item.id}`;
      return `<tr>
        <td>${escapeHtml(item.name)}</td>
        <td class="num">${escapeHtml(item.humanPrice)}</td>
        <td><a href="${escapeHtml(origin + path)}"><code>${escapeHtml(path)}</code></a></td>
      </tr>`;
    })
    .join('\n');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>nexusPay demo merchant</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #121417; --panel: #191c20; --surface-muted: #20242a; --line: #2a2f36;
      --ink: #e6e9ec; --muted: #9aa2ab; --ok: #4fbf9c; --bad: #d8685b;
      font-family: system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--ink);
    }
    body { max-width: 1040px; margin: 32px auto; padding: 0 16px; line-height: 1.5; background: var(--bg); }
    .card { background: var(--panel); border: 1px solid var(--line); border-radius: 12px; padding: 20px; margin-bottom: 16px; min-width: 0; }
    .columns { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 16px; align-items: start; }
    .columns .card { margin-bottom: 0; }
    .stack { display: grid; gap: 16px; min-width: 0; }
    @media (max-width: 760px) { .columns { grid-template-columns: minmax(0, 1fr); } }
    .wallet { display: inline-flex; align-items: center; gap: 6px; }
    button.copy { display: inline-flex; padding: 3px; border: 0; border-radius: 6px; background: none; color: var(--muted); cursor: pointer; }
    button.copy:hover { background: var(--surface-muted); color: var(--ink); }
    button.copy svg { width: 14px; height: 14px; }
    button.copy .done, button.copy.copied .idle { display: none; }
    button.copy.copied .done { display: inline; color: var(--ok); }
    h1 { font-size: 20px; margin: 0 0 4px; }
    h2 { font-size: 15px; margin: 0 0 8px; }
    .muted { color: var(--muted); font-size: 13px; }
    .failed { color: var(--bad); }
    table { width: 100%; border-collapse: collapse; font-size: 14px; }
    th, td { text-align: left; padding: 8px; border-bottom: 1px solid var(--line); }
    th { font-size: 12px; color: var(--muted); font-weight: 600; }
    tr:last-child td { border-bottom: 0; }
    .num { font-variant-numeric: tabular-nums; white-space: nowrap; }
    code { font-family: ui-monospace, SFMono-Regular, monospace; font-size: 13px; }
    a { color: var(--ok); text-decoration: none; }
    a:hover { text-decoration: underline; }
  </style>
</head>
<body>
  <div class="card">
    <h1>nexusPay demo merchant</h1>
    <div class="muted">x402 · Solana Devnet · USDC · wallet <span class="wallet"><span title="${escapeHtml(env.MERCHANT_WALLET)}">${escapeHtml(shortKey(env.MERCHANT_WALLET))}</span>${copyButton(env.MERCHANT_WALLET, 'Copy wallet address')}</span></div>
    ${view.workerPubkey ? `<div class="muted">Task Vault worker <span class="wallet"><span title="${escapeHtml(view.workerPubkey)}">${escapeHtml(shortKey(view.workerPubkey))}</span>${copyButton(view.workerPubkey, 'Copy worker address')}</span></div>` : ''}
  </div>
  <div class="columns">
    <div class="card">
      <h2>Paid endpoints</h2>
      <table>
        <thead><tr><th>Item</th><th>Price</th><th>Endpoint</th></tr></thead>
        <tbody>${itemRows}</tbody>
      </table>
    </div>
    <div class="stack">
      <div class="card">
        <h2>Recent payments</h2>
        <table>
          <thead><tr><th>Transaction</th><th>Time (UTC)</th><th>Status</th></tr></thead>
          <tbody>${signatureRows(view.sales, 'No payments yet.')}</tbody>
        </table>
      </div>
      ${view.workerPubkey ? `<div class="card">
        <h2>Task Vault work</h2>
        <table>
          <thead><tr><th>Transaction</th><th>Time (UTC)</th><th>Status</th></tr></thead>
          <tbody>${signatureRows(view.workerActivity, 'No Task Vault work yet.')}</tbody>
        </table>
      </div>` : ''}
    </div>
  </div>
  <script>
    document.querySelectorAll('button.copy').forEach((button) => {
      button.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(button.dataset.copy);
          button.classList.add('copied');
          button.title = 'Copied';
        } catch {
          button.title = 'Clipboard is not available; copy the address from the tooltip';
          return;
        }
        setTimeout(() => { button.classList.remove('copied'); button.title = button.dataset.label; }, 1500);
      });
    });
  </script>
</body>
</html>`;
}

export async function handleRequest(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);

  if (request.method === 'GET' && url.pathname === '/') {
    const workerPubkey = workerKeypair(env)?.publicKey.toBase58() ?? null;
    const [sales, workerActivity] = await Promise.all([fetchRecentPayments(env), fetchWorkerActivity(env, workerPubkey)]);
    return new Response(renderHomePage(url.origin, env, { sales, workerPubkey, workerActivity }), {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });
  }

  if (request.method === 'GET' && url.pathname === '/health') {
    return jsonResponse({ ok: true, network: 'solana:devnet', merchantWallet: env.MERCHANT_WALLET }, 200);
  }

  if (url.pathname.startsWith('/worker')) return handleWorkerRequest(request, url, env);

  const itemMatch = url.pathname.match(/^\/items\/([a-z0-9_-]+)$/i);
  if (request.method === 'GET' && itemMatch) {
    const startedAt = Date.now();
    const itemId = itemMatch[1]!;
    const item = CATALOG.find((entry) => entry.id === itemId);
    const payTo = item ? payToForItem(item, env) : null;
    if (!item || !payTo) {
      return jsonResponse({ error: 'Item not found' }, 404);
    }

    const feePayer = await fetchFeePayer(env);
    if (!feePayer) {
      return jsonResponse({ error: 'Facilitator does not list Solana devnet' }, 502);
    }
    const resourceUrl = url.toString();
    const requirements = paymentRequirements(env, item, payTo, feePayer);

    const paymentHeader = request.headers.get(PAYMENT_SIGNATURE_HEADER);
    if (!paymentHeader) {
      return paymentRequired(resourceUrl, item, requirements, 'PAYMENT-SIGNATURE header is required');
    }

    let paymentPayload: unknown;
    try {
      paymentPayload = decodeBase64Json(paymentHeader);
      if (!paymentPayload || typeof paymentPayload !== 'object' || Array.isArray(paymentPayload)) {
        throw new Error('payload must be a JSON object');
      }
    } catch {
      return paymentRequired(resourceUrl, item, requirements, 'Invalid PAYMENT-SIGNATURE header');
    }

    // The server's own requirements, never the client's copy, decide what counts as paid.
    const facilitatorBody = JSON.stringify({ x402Version: 2, paymentPayload, paymentRequirements: requirements });
    // Settle is never timed out: once the facilitator has the signed transfer it can land on chain,
    // so the merchant waits for the facilitator's own answer rather than reporting a failure early.
    const post = (path: string, timeoutMs?: number) =>
      fetch(`${facilitatorUrl(env)}/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: facilitatorBody,
        ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
      });

    let verifyRes: Response;
    try {
      verifyRes = await post('verify', FETCH_TIMEOUT_MS);
    } catch {
      return jsonResponse({ error: 'Facilitator request failed' }, 502);
    }
    const verifyJson = (await verifyRes.json().catch(() => null)) as { isValid?: boolean; invalidReason?: string; payer?: string } | null;
    if (!verifyRes.ok || !verifyJson?.isValid) {
      return paymentRequired(resourceUrl, item, requirements, verifyJson?.invalidReason || 'Payment verification failed', {
        httpStatus: verifyRes.status,
        ...verifyJson,
      });
    }

    // The facilitator may broadcast the transfer and still answer with a failure (or no answer).
    // The chain decides: a transfer that landed during this request is paid for.
    const landedSince = Math.floor(startedAt / 1000) - 2;
    const settledOnChain = async (): Promise<Response | null> => {
      const landed = await waitForLandedPayment(env, payTo, clientSignatures(paymentPayload), landedSince);
      if (!landed) return null;
      console.warn('x402 settle reported failure but the payment landed', landed);
      return paidResponse(item, { success: true, transaction: landed, network: SOLANA_DEVNET, payer: verifyJson.payer ?? '' });
    };

    let settleRes: Response;
    try {
      settleRes = await post('settle');
    } catch (err) {
      console.error('x402 settle request failed', err instanceof Error ? err.message : String(err));
      return (await settledOnChain()) ?? jsonResponse({ error: 'Facilitator request failed' }, 502);
    }
    const settleJson = (await settleRes.json().catch(() => null)) as SettleResponse | null;
    if (!settleRes.ok || !settleJson?.success) {
      console.error('x402 settle failed', JSON.stringify({ httpStatus: settleRes.status, ...settleJson }));
      const paid = await settledOnChain();
      if (paid) return paid;
      // The facilitator's own answer, so a failed settlement can be diagnosed from the client.
      return paymentRequired(
        resourceUrl,
        item,
        requirements,
        settleJson?.errorMessage || settleJson?.errorReason || 'Payment settlement failed',
        { httpStatus: settleRes.status, ...settleJson },
      );
    }

    return paidResponse(item, {
      success: true,
      transaction: settleJson.transaction ?? '',
      network: settleJson.network ?? SOLANA_DEVNET,
      payer: settleJson.payer ?? '',
    });
  }

  return jsonResponse({ error: 'Not found' }, 404);
}

const JOB_FIELDS = ['owner', 'taskId', 'paymentId', 'serviceId', 'requestHash'] as const;

async function handleWorkerRequest(request: Request, url: URL, env: Env): Promise<Response> {
  try {
    if (request.method === 'GET' && url.pathname === '/worker') {
      const keypair = workerKeypair(env);
      if (!keypair) return jsonResponse({ error: 'worker_not_configured' }, 503);
      return jsonResponse({ pubkey: keypair.publicKey.toBase58(), wallet: env.MERCHANT_WALLET, network: 'solana:devnet' }, 200);
    }
    if (request.method === 'POST' && url.pathname === '/worker/jobs') {
      const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
      const valid = body
        && JOB_FIELDS.every((key) => typeof body[key] === 'string' && (body[key] as string).length > 0 && (body[key] as string).length <= 128)
        && (body.scenario === undefined || body.scenario === 'valid' || body.scenario === 'invalid_schema');
      if (!valid) return jsonResponse({ error: 'invalid_job' }, 400);
      return jsonResponse(await runJob(env, body as JobRequest), 200);
    }
    if (request.method === 'POST' && url.pathname === '/worker/settlements') {
      const body = (await request.json().catch(() => null)) as { transaction?: unknown } | null;
      if (typeof body?.transaction !== 'string' || body.transaction.length > 4096) {
        return jsonResponse({ error: 'invalid_transaction' }, 400);
      }
      return jsonResponse(await signSettlement(env, body.transaction), 200);
    }
    return jsonResponse({ error: 'Not found' }, 404);
  } catch (error) {
    if (error instanceof WorkerError) return jsonResponse({ error: error.code }, error.status);
    return jsonResponse({ error: 'worker_failed' }, 500);
  }
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handleRequest(request, env);
  },
};
