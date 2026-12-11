import { buildApprovalMessage, type PaymentRequest } from '@nexus/shared';
import type { UserContext } from './context.js';
import { safeEqual, verifyMessageSignature } from './crypto.js';
import { execute } from './pipeline.js';

export class ApprovalError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

async function markApprovalExpired(
  userCtx: UserContext,
  request: PaymentRequest,
): Promise<PaymentRequest> {
  if (request.status !== 'pending_approval' || !request.approval) return request;
  const updated = await userCtx.repos.requests.putRequest(userCtx.ownerPubkey, {
    ...request,
    status: 'expired',
    error: { code: 'expired', message: 'approval window closed' },
  });
  await userCtx.audit.record('approval.expired', request.id, {
    expiresAt: request.approval.payload.expiresAt,
  });
  return updated;
}

export async function expirePendingApprovals(
  userCtx: UserContext,
  now = Date.now(),
): Promise<PaymentRequest[]> {
  const pending = await userCtx.repos.requests.listPendingApprovals(userCtx.ownerPubkey);
  const expired: PaymentRequest[] = [];
  for (const request of pending) {
    if (
      request.status !== 'pending_approval' ||
      !request.approval ||
      new Date(request.approval.payload.expiresAt).getTime() > now
    ) {
      continue;
    }
    expired.push(await markApprovalExpired(userCtx, request));
  }
  return expired;
}

export async function cancelRequest(
  userCtx: UserContext,
  requestId: string,
): Promise<PaymentRequest> {
  const request = await userCtx.repos.requests.getRequest(userCtx.ownerPubkey, requestId);
  if (!request) throw new ApprovalError('not_found', 'request not found');
  if (request.status !== 'pending_approval' || !request.approval) {
    throw new ApprovalError('bad_status', `request is ${request.status}, not pending_approval`);
  }
  const updated = await userCtx.repos.requests.putRequest(userCtx.ownerPubkey, {
    ...request,
    status: 'denied',
    error: { code: 'cancelled', message: 'cancelled by owner' },
  });
  await userCtx.audit.record('approval.cancelled', request.id, {});
  return updated;
}

export async function approveRequest(
  userCtx: UserContext,
  input: { requestId: string; signature: string; signerPubkey: string },
): Promise<PaymentRequest> {
  const request = await userCtx.repos.requests.getRequest(userCtx.ownerPubkey, input.requestId);
  if (!request) throw new ApprovalError('not_found', 'request not found');
  if (!request.approval) throw new ApprovalError('no_approval', 'request has no pending approval');

  const reject = async (code: string, message: string): Promise<never> => {
    await userCtx.audit.record('approval.rejected', request.id, {
      code,
      message,
      signer: input.signerPubkey,
    });
    throw new ApprovalError(code, message);
  };

  const tenant = await userCtx.repos.tenants.getTenant(userCtx.ownerPubkey);
  if (tenant?.frozenAt) {
    await reject('agent_frozen', 'agent is frozen by owner');
  }

  if (request.status !== 'pending_approval') {
    await reject('bad_status', `request is ${request.status}, not pending_approval`);
  }
  if (request.approval.consumedAt) {
    await reject('replay', 'this approval was already used');
  }
  if (new Date(request.approval.payload.expiresAt).getTime() <= Date.now()) {
    await markApprovalExpired(userCtx, request);
    await reject('expired', 'approval expired; re-run the command to get a fresh one');
  }

  if (!(await safeEqual(userCtx.ownerPubkey, input.signerPubkey))) {
    await reject('wrong_signer', 'signature is not from the bound owner wallet');
  }

  const policy = await userCtx.getPolicy();
  if (policy.version !== request.approval.payload.policyVersion) {
    await reject(
      'policy_changed',
      `approval was issued under policy v${request.approval.payload.policyVersion}, current is v${policy.version}`,
    );
  }

  const action = request.decision?.resolved;
  const payload = request.approval.payload;
  const matchesAction =
    action?.type === 'transfer_sol'
      ? payload.actionType === 'transfer_sol' &&
        payload.requestId === request.id &&
        payload.agentId === request.agentId &&
        payload.recipient === action.recipient &&
        payload.amount === action.lamports &&
        payload.mint === 'native'
      : action?.type === 'transfer_spl'
        ? payload.actionType === 'transfer_spl' &&
          payload.requestId === request.id &&
          payload.agentId === request.agentId &&
          payload.recipient === action.recipient &&
          payload.amount === action.amount &&
          payload.mint === action.mint
        : false;
  if (!matchesAction) {
    await reject('approval_mismatch', 'approval payload does not match the executable action');
  }

  const expected = buildApprovalMessage(request.approval.payload);
  if (expected !== request.approval.message) {
    await reject('message_mismatch', 'stored approval message does not match its payload');
  }
  if (
    !verifyMessageSignature({
      message: expected,
      signatureBase58: input.signature,
      pubkeyBase58: input.signerPubkey,
    })
  ) {
    await reject('bad_signature', 'signature does not verify against the approval message');
  }

  const now = new Date().toISOString();
  const approved: PaymentRequest = {
    ...request,
    status: 'approved',
    updatedAt: now,
    approval: {
      ...request.approval,
      signature: input.signature,
      signerPubkey: input.signerPubkey,
      signedAt: now,
      consumedAt: now,
    },
  };

  // Atomic DB guard: only one concurrent isolate can transition pending_approval -> approved.
  const won = await userCtx.repos.requests.tryMarkApproved(
    userCtx.ownerPubkey,
    request.id,
    approved,
  );
  if (!won) {
    await reject('bad_status', 'request is no longer pending_approval');
  }

  await userCtx.audit.record('approval.accepted', request.id, {
    signer: input.signerPubkey,
    policyVersion: policy.version,
  });

  return execute(userCtx, approved);
}
