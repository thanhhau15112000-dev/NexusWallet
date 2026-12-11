import {
  AGENT_ERROR_REMEDIATION,
  buildApprovalMessage,
  evaluatePolicy,
  formatSol,
  lamportsToSol,
  solToLamports,
  spentLamportsInWindow,
  type AgentErrorCode,
  type ApprovalPayload,
  type ExecutionRecord,
  type ModelAction,
  type ModelContext,
  type PaymentRequest,
  type Policy,
  type PolicyDecision,
  type ResolvedAction,
} from '@nexus/shared';
import {
  FEE_BUFFER_LAMPORTS,
  InsufficientFundsError,
  TransactionSimulationError,
  explorerTxUrl,
  getLamportBalance,
  transferSol,
  transferSpl,
} from './chain.js';
import type { UserContext } from './context.js';
import { randomNonce } from './crypto.js';
import { mockPlan } from './model/mock.js';

function modelContext(policy: Policy, cluster: string): ModelContext {
  return {
    agentId: policy.agentId,
    cluster,
    maxSolPerTx: policy.maxSolLamportsPerTx,
    recipients: policy.allowedRecipients,
    mints: policy.allowedMints,
  };
}

function newRequest(
  agentId: string,
  prompt: string,
  idempotencyKey: string | null,
): PaymentRequest {
  const now = new Date().toISOString();
  return {
    id: `req_${crypto.randomUUID().slice(0, 12)}`,
    agentId,
    createdAt: now,
    updatedAt: now,
    status: 'planned',
    prompt,
    idempotencyKey,
    intent: null,
    plan: null,
    decision: null,
    modelTrace: null,
    approval: null,
    execution: null,
    balanceLamports: null,
    error: null,
  };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function agentError(
  code: AgentErrorCode,
  message: string,
  details: Record<string, unknown> = {},
) {
  return { code, message, remediation: AGENT_ERROR_REMEDIATION[code], details };
}

function planMatchesIntent(
  intent: NonNullable<PaymentRequest['intent']>,
  action: NonNullable<PaymentRequest['plan']>['action'],
  policy: Policy,
): boolean {
  if (intent.operation === 'unknown') return action.type === 'request_manual_approval';
  if (intent.operation === 'get_balance') return action.type === 'get_balance';

  const { recipient, amount, asset } = intent.entities;
  if (!recipient || amount === undefined) return false;

  const sameConfiguredReference = (
    expected: string,
    planned: string,
    entries: { label: string; address: string }[],
  ): boolean => {
    const expectedValue = expected.trim();
    const plannedValue = planned.trim();
    if (expectedValue === plannedValue) return true;

    const resolve = (value: string) =>
      entries.find(
        (entry) =>
          entry.address === value || entry.label.toLowerCase() === value.toLowerCase(),
      )?.address;
    const expectedAddress = resolve(expectedValue);
    return expectedAddress !== undefined && expectedAddress === resolve(plannedValue);
  };

  if (intent.operation === 'transfer_sol') {
    if (action.type !== 'transfer_sol') return false;
    const amountIsLamports = /^lamports?$/i.test(asset ?? '');
    const requestedLamports = amountIsLamports ? Math.round(amount) : solToLamports(amount);
    return (
      Number.isSafeInteger(requestedLamports) &&
      requestedLamports === solToLamports(action.amountSol) &&
      sameConfiguredReference(recipient, action.recipient, policy.allowedRecipients)
    );
  }

  if (action.type !== 'transfer_spl' || !asset) return false;
  return (
    amount === action.amount &&
    sameConfiguredReference(recipient, action.recipient, policy.allowedRecipients) &&
    sameConfiguredReference(asset, action.mint, policy.allowedMints)
  );
}

export type AgentAction = Exclude<ModelAction, { type: 'request_manual_approval' }>;

export class IdempotencyConflictError extends Error {
  constructor(key: string) {
    super(`idempotency key ${key} was already used for a different request`);
    this.name = 'IdempotencyConflictError';
  }
}

async function isFrozen(userCtx: UserContext): Promise<boolean> {
  const tenant = await userCtx.repos.tenants.getTenant(userCtx.ownerPubkey);
  return Boolean(tenant?.frozenAt);
}

async function putRequestSafe(
  userCtx: UserContext,
  request: PaymentRequest,
): Promise<PaymentRequest> {
  return userCtx.repos.requests.putRequest(userCtx.ownerPubkey, request);
}

async function dispatchDecision(
  userCtx: UserContext,
  request: PaymentRequest,
  decision: PolicyDecision,
  currentPolicy: Policy,
): Promise<PaymentRequest> {
  if (await isFrozen(userCtx)) {
    const isBalanceRead =
      request.plan?.action.type === 'get_balance' || decision.resolved?.type === 'get_balance';
    if (!isBalanceRead) {
      const frozenDecision: PolicyDecision = {
        verdict: 'deny',
        policyVersion: currentPolicy.version,
        reasons: ['agent is frozen by owner'],
        resolved: null,
        code: 'AGENT_FROZEN',
      };
      const denied = await putRequestSafe(userCtx, {
        ...request,
        decision: frozenDecision,
        status: 'denied',
        error: agentError('AGENT_FROZEN', 'agent is frozen by owner'),
      });
      await userCtx.audit.record('tx.blocked', request.id, { reason: 'agent_frozen' });
      return denied;
    }
  }

  request = await putRequestSafe(userCtx, { ...request, decision });
  await userCtx.audit.record('policy.decided', request.id, {
    verdict: decision.verdict,
    reasons: decision.reasons,
    policyVersion: decision.policyVersion,
  });

  if (decision.verdict === 'deny' || !decision.resolved) {
    return putRequestSafe(userCtx, {
      ...request,
      status: 'denied',
      error: agentError(
        decision.code ?? 'NO_EXECUTABLE_ACTION',
        decision.reasons.join('; '),
        decision.details,
      ),
    });
  }

  if (decision.verdict === 'require_approval') {
    const resolved = decision.resolved;
    if (resolved.type === 'get_balance') {
      return putRequestSafe(userCtx, {
        ...request,
        status: 'denied',
        error: agentError('NO_EXECUTABLE_ACTION', 'action is not approvable'),
      });
    }

    const payload: ApprovalPayload = {
      requestId: request.id,
      agentId: currentPolicy.agentId,
      policyVersion: currentPolicy.version,
      actionType: resolved.type,
      recipient: resolved.recipient,
      amount: resolved.type === 'transfer_sol' ? resolved.lamports : resolved.amount,
      mint: resolved.type === 'transfer_sol' ? 'native' : resolved.mint,
      nonce: randomNonce(),
      expiresAt: new Date(Date.now() + userCtx.config.APPROVAL_TTL_SECONDS * 1000).toISOString(),
    };

    request = await putRequestSafe(userCtx, {
      ...request,
      status: 'pending_approval',
      approval: {
        payload,
        message: buildApprovalMessage(payload),
        signature: null,
        signerPubkey: null,
        signedAt: null,
        consumedAt: null,
      },
    });
    await userCtx.audit.record('approval.requested', request.id, { payload });
    return request;
  }

  const autoApproved = await putRequestSafe(userCtx, { ...request, status: 'auto_approved' });
  return execute(userCtx, autoApproved);
}

async function processCommand(
  userCtx: UserContext,
  input: { prompt: string; idempotencyKey?: string | null },
  idempotencyKey: string | null,
): Promise<PaymentRequest> {
  const policy = await userCtx.getPolicy();
  let request = await putRequestSafe(
    userCtx,
    newRequest(policy.agentId, input.prompt, idempotencyKey),
  );
  await userCtx.pruneRequests();
  await userCtx.audit.record('request.created', request.id, { prompt: input.prompt });

  const mctx = modelContext(policy, userCtx.config.SOLANA_CLUSTER);
  let intent;
  let plan;
  try {
    intent = await userCtx.model.understand(input.prompt, mctx);
    plan = await userCtx.model.plan(intent.value, mctx);
  } catch (err) {
    await userCtx.audit.record('model.failed', request.id, { error: errorMessage(err) });
    return putRequestSafe(userCtx, {
      ...request,
      status: 'failed',
      error: { code: 'model_error', message: errorMessage(err) },
    });
  }

  if (
    plan.value.action.type === 'request_manual_approval' &&
    (intent.value.operation === 'transfer_sol' || intent.value.operation === 'transfer_spl')
  ) {
    const deterministic = mockPlan(intent.value, mctx);
    if (deterministic.action.type !== 'request_manual_approval') {
      plan = {
        value: deterministic,
        meta: {
          name: 'mock',
          model: 'deterministic',
          fallback: true,
          ms: plan.meta.ms,
          error: `planner returned request_manual_approval for a ${intent.value.operation} intent`,
        },
      };
    }
  }

  request = await putRequestSafe(userCtx, {
    ...request,
    intent: intent.value,
    plan: plan.value,
    modelTrace: { stage1: intent.meta, stage2: plan.meta },
  });
  await userCtx.audit.record('model.planned', request.id, {
    intent: intent.value,
    plan: plan.value,
    trace: { stage1: intent.meta, stage2: plan.meta },
  });

  const [currentPolicy, allRequests] = await Promise.all([
    userCtx.getPolicy(),
    userCtx.repos.requests.listRequests(userCtx.ownerPubkey, 500),
  ]);
  const spentLamports24h = spentLamportsInWindow(allRequests);
  const baseDecision = planMatchesIntent(intent.value, plan.value.action, currentPolicy)
    ? evaluatePolicy(currentPolicy, plan.value.action, { spentLamports24h })
    : {
        verdict: 'deny' as const,
        policyVersion: currentPolicy.version,
        reasons: ['model plan does not match the classified intent'],
        resolved: null,
        code: 'MODEL_PLAN_MISMATCH' as const,
      };
  const decision =
    intent.value.requiresHuman &&
    baseDecision.verdict === 'allow' &&
    baseDecision.resolved?.type !== 'get_balance'
      ? {
          ...baseDecision,
          verdict: 'require_approval' as const,
          reasons: [...baseDecision.reasons, 'model requested human approval'],
        }
      : baseDecision;
  return dispatchDecision(userCtx, request, decision, currentPolicy);
}

function describeAction(action: AgentAction): string {
  switch (action.type) {
    case 'get_balance':
      return '[agent] get_balance';
    case 'transfer_sol':
      return `[agent] transfer_sol ${action.amountSol} SOL -> ${action.recipient}`;
    case 'transfer_spl':
      return `[agent] transfer_spl ${action.amount} ${action.mint} -> ${action.recipient}`;
  }
}

async function processAction(
  userCtx: UserContext,
  action: AgentAction,
  idempotencyKey: string | null,
): Promise<PaymentRequest> {
  const policy = await userCtx.getPolicy();
  const request = await putRequestSafe(userCtx, {
    ...newRequest(policy.agentId, describeAction(action), idempotencyKey),
    plan: { action, rationale: 'structured action submitted by an external agent', confidence: 1 },
  });
  await userCtx.pruneRequests();
  await userCtx.audit.record('request.created', request.id, { source: 'agent_action', action });

  const allRequests = await userCtx.repos.requests.listRequests(userCtx.ownerPubkey, 500);
  const spentLamports24h = spentLamportsInWindow(allRequests);
  return dispatchDecision(
    userCtx,
    request,
    evaluatePolicy(policy, action, { spentLamports24h }),
    policy,
  );
}

function actionFingerprint(action: AgentAction): string {
  return JSON.stringify(action);
}

async function dedupe(
  userCtx: UserContext,
  idempotencyKey: string,
  fingerprint: string | null,
  matchesExisting: (existing: PaymentRequest) => boolean,
  run: () => Promise<PaymentRequest>,
): Promise<PaymentRequest> {
  const existing = await userCtx.repos.requests.findByIdempotencyKey(
    userCtx.ownerPubkey,
    idempotencyKey,
  );
  if (existing) {
    if (fingerprint !== null && !matchesExisting(existing)) {
      throw new IdempotencyConflictError(idempotencyKey);
    }
    return existing;
  }

  try {
    return await run();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('UNIQUE')) {
      const raced = await userCtx.repos.requests.findByIdempotencyKey(
        userCtx.ownerPubkey,
        idempotencyKey,
      );
      if (raced) {
        if (fingerprint !== null && !matchesExisting(raced)) {
          throw new IdempotencyConflictError(idempotencyKey);
        }
        return raced;
      }
    }
    throw err;
  }
}

export async function runCommand(
  userCtx: UserContext,
  input: { prompt: string; idempotencyKey?: string | null },
): Promise<PaymentRequest> {
  const idempotencyKey = input.idempotencyKey?.trim() || null;
  if (!idempotencyKey) return processCommand(userCtx, input, null);
  return dedupe(userCtx, idempotencyKey, null, () => true, () =>
    processCommand(userCtx, { ...input, idempotencyKey }, idempotencyKey),
  );
}

export async function runAction(
  userCtx: UserContext,
  input: { action: AgentAction; idempotencyKey?: string | null },
): Promise<PaymentRequest> {
  const idempotencyKey = input.idempotencyKey?.trim() || null;
  if (!idempotencyKey) return processAction(userCtx, input.action, null);
  const fingerprint = actionFingerprint(input.action);
  return dedupe(
    userCtx,
    idempotencyKey,
    fingerprint,
    (existing) =>
      existing.intent === null &&
      existing.plan !== null &&
      existing.plan.action.type !== 'request_manual_approval' &&
      actionFingerprint(existing.plan.action) === fingerprint,
    () => processAction(userCtx, input.action, idempotencyKey),
  );
}

export async function execute(
  userCtx: UserContext,
  request: PaymentRequest,
): Promise<PaymentRequest> {
  const action: ResolvedAction | null | undefined = request.decision?.resolved;
  if (!action) {
    return putRequestSafe(userCtx, {
      ...request,
      status: 'failed',
      error: { code: 'no_action', message: 'request has no resolved action' },
    });
  }

  if (action.type !== 'get_balance') {
    const currentPolicy = await userCtx.getPolicy();
    if (request.decision?.policyVersion !== currentPolicy.version) {
      const message = 'policy changed before execution; re-run the command';
      await userCtx.audit.record('tx.blocked', request.id, { reason: 'policy_changed' });
      return putRequestSafe(userCtx, {
        ...request,
        status: 'denied',
        error: { code: 'policy_changed', message },
      });
    }
    if (await isFrozen(userCtx)) {
      const message = 'agent is frozen by owner';
      await userCtx.audit.record('tx.blocked', request.id, { reason: 'agent_frozen' });
      return putRequestSafe(userCtx, {
        ...request,
        status: 'denied',
        error: agentError('AGENT_FROZEN', message),
      });
    }
  }

  try {
    if (action.type === 'get_balance') {
      const lamports = await getLamportBalance(userCtx.connection, userCtx.agentPubkey);
      return putRequestSafe(userCtx, { ...request, status: 'confirmed', balanceLamports: lamports });
    }

    const submittedAt = new Date().toISOString();
    const result =
      action.type === 'transfer_sol'
        ? await transferSol({
            connection: userCtx.connection,
            payer: userCtx.signer,
            recipient: action.recipient,
            lamports: action.lamports,
          })
        : await transferSpl({
            connection: userCtx.connection,
            payer: userCtx.signer,
            recipient: action.recipient,
            mint: action.mint,
            amount: action.amount,
          });

    const execution: ExecutionRecord = {
      signature: result.signature,
      explorerUrl: explorerTxUrl(result.signature, userCtx.config.SOLANA_CLUSTER),
      submittedAt,
      confirmedAt: new Date().toISOString(),
      slot: result.slot,
    };
    await userCtx.audit.record('tx.confirmed', request.id, { action, ...execution });

    return putRequestSafe(userCtx, { ...request, status: 'confirmed', execution });
  } catch (err) {
    if (err instanceof InsufficientFundsError) {
      await userCtx.audit.record('tx.failed', request.id, { error: err.message });
      return putRequestSafe(userCtx, {
        ...request,
        status: 'failed',
        error: agentError(
          'INSUFFICIENT_FUNDS_INCLUDING_FEES',
          `agent wallet holds ${formatSol(err.balanceLamports)}, needs ${formatSol(err.requiredLamports)} including the fee and rent-exempt reserves`,
          {
            balanceSol: lamportsToSol(err.balanceLamports),
            balanceLamports: err.balanceLamports,
            requiredSol: lamportsToSol(err.requiredLamports),
            requiredLamports: err.requiredLamports,
            feeReserveLamports: FEE_BUFFER_LAMPORTS,
            rentReserveLamports: err.rentReserveLamports,
            maxSendableSol: lamportsToSol(err.maxSendableLamports),
            maxSendableLamports: err.maxSendableLamports,
          },
        ),
      });
    }
    if (err instanceof TransactionSimulationError) {
      await userCtx.audit.record('tx.simulation_failed', request.id, {
        error: err.simulationError,
        logs: err.logs,
      });
    }
    await userCtx.audit.record('tx.failed', request.id, { error: errorMessage(err) });
    return putRequestSafe(userCtx, {
      ...request,
      status: 'failed',
      error: { code: 'execution_failed', message: errorMessage(err) },
    });
  }
}
