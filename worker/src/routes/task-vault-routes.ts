import { Hono } from 'hono';
import { z } from 'zod';
import {
  AGENT_ERROR_REMEDIATION,
  PubkeySchema,
  TASK_RECEIPT_ACCOUNT_SIZE,
  TASK_VAULT_PROGRAM_PUBKEY,
  computeCanonicalSeed,
  computeOutputHash,
  computeReceiptHash,
  computeTaskAcceptanceMessage,
  deriveEscrowPda,
  deriveReceiptPda,
  deriveTaskCapabilityPda,
  deriveVaultPda,
  executeTaskPaymentInstruction,
  settleAcceptedOutputInstruction,
  validateTaskTransition,
} from '@nexus/shared';
import { Ed25519Program, PublicKey, SystemProgram, type TransactionInstruction } from '@solana/web3.js';
import bs58 from 'bs58';
import nacl from 'tweetnacl';
import type { UserContext } from '../context.js';
import { verifyMessageSignature } from '../crypto.js';
import { submitTaskVaultInstruction } from '../task-vault-chain.js';
import { getRuntime, parseBody, resolveUserContext, type AppEnv } from './helpers.js';

const encoder = new TextEncoder();

async function hasConfirmedSignature(userCtx: UserContext, signature: string): Promise<boolean> {
  const statuses = await userCtx.connection.getSignatureStatuses([signature], {
    searchTransactionHistory: true,
  });
  const status = statuses.value[0];
  return Boolean(
    status &&
      !status.err &&
      (status.confirmationStatus === 'confirmed' || status.confirmationStatus === 'finalized'),
  );
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

async function taskCapabilityMatchesOnChain(
  userCtx: UserContext,
  expected: {
    owner: string;
    agentSigner: string;
    taskId: string;
    budgetLamports: number;
    perPaymentCapLamports: number;
    expiry: number;
    allowedWorker?: string;
    allowedServiceId?: string;
  },
): Promise<boolean> {
  const [taskPda] = deriveTaskCapabilityPda(new PublicKey(expected.owner), expected.taskId);
  const [vaultPda] = deriveVaultPda(taskPda);
  const [taskInfo, vaultInfo] = await Promise.all([
    userCtx.connection.getAccountInfo(taskPda, 'confirmed'),
    userCtx.connection.getAccountInfo(vaultPda, 'confirmed'),
  ]);
  if (
    !taskInfo ||
    !vaultInfo ||
    !taskInfo.owner.equals(TASK_VAULT_PROGRAM_PUBKEY) ||
    !vaultInfo.owner.equals(TASK_VAULT_PROGRAM_PUBKEY) ||
    taskInfo.data.length < 207
  ) {
    return false;
  }

  const data = new Uint8Array(taskInfo.data);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const expectedWorker = expected.allowedWorker
    ? new PublicKey(expected.allowedWorker).toBytes()
    : PublicKey.default.toBytes();
  const expectedService = expected.allowedServiceId
    ? computeCanonicalSeed(expected.allowedServiceId)
    : new Uint8Array(32);

  return (
    bytesEqual(data.subarray(8, 40), new PublicKey(expected.owner).toBytes()) &&
    bytesEqual(data.subarray(40, 72), new PublicKey(expected.agentSigner).toBytes()) &&
    bytesEqual(data.subarray(72, 104), computeCanonicalSeed(expected.taskId)) &&
    Number(view.getBigUint64(104, true)) === expected.budgetLamports &&
    Number(view.getBigUint64(120, true)) === expected.perPaymentCapLamports &&
    Number(view.getBigInt64(128, true)) === expected.expiry &&
    bytesEqual(data.subarray(143, 175), expectedWorker) &&
    bytesEqual(data.subarray(175, 207), expectedService)
  );
}

const CreateTaskBody = z.object({
  taskId: z.string().trim().min(1).max(64),
  budgetLamports: z.number().int().positive(),
  perPaymentCapLamports: z.number().int().positive(),
  expiry: z.number().int().positive(),
  allowedWorker: PubkeySchema.optional(),
  allowedServiceId: z.string().trim().min(1).max(64).optional(),
  txSignature: z.string().trim().optional(),
  isSimulated: z.boolean().optional(),
});

const ExecutePaymentBody = z.object({
  paymentId: z.string().trim().min(1).max(64),
  worker: PubkeySchema,
  serviceId: z.string().trim().min(1).max(64),
  amountLamports: z.number().int().positive().safe(),
  requestHash: z.string().trim().min(1),
  txSignature: z.string().trim().optional(),
  isSimulated: z.boolean().optional(),
});

const DeliveryBody = z.object({
  resultHash: z.string().regex(/^[0-9a-f]{64}$/),
  resultPayload: z.record(z.unknown()).refine((value) => Object.keys(value).length > 0),
  workerPubkey: PubkeySchema,
  workerSignature: z.string().trim().min(1).max(200),
});

const SettlePaymentBody = z.object({
  resultHash: z.string().trim().min(1),
  workerPubkey: PubkeySchema,
  workerSignature: z.string().trim().min(1),
  txSignature: z.string().trim().optional(),
  isSimulated: z.boolean().optional(),
  ownerSignature: z.string().trim().max(200).optional(),
});

const MockServiceBody = z.object({
  taskId: z.string().trim().min(1).max(64),
  paymentId: z.string().trim().min(1).max(64).default('payment-0'),
  serviceId: z.string().trim().min(1).max(64),
  payload: z.record(z.unknown()).default({}),
});

export function createTaskVaultRoutes(): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();

  routes.get('/api/tasks', async (c) => {
    const userCtx = await resolveUserContext(c);
    return c.json({ tasks: await userCtx.repos.tasks.getTasks(userCtx.ownerPubkey) });
  });

  routes.get('/api/tasks/:taskId', async (c) => {
    const userCtx = await resolveUserContext(c);
    const taskId = c.req.param('taskId');
    const task = await userCtx.repos.tasks.getTask(userCtx.ownerPubkey, taskId);
    if (!task) return c.json({ error: 'task_not_found' }, 404);
    const [payments, receipts] = await Promise.all([
      userCtx.repos.tasks.getPayments(userCtx.ownerPubkey, taskId),
      userCtx.repos.tasks.getReceipts(userCtx.ownerPubkey, taskId),
    ]);
    return c.json({ task, payments, receipts });
  });

  routes.post('/api/tasks', async (c) => {
    const userCtx = await resolveUserContext(c);
    const body = await parseBody(c, CreateTaskBody);
    const owner = userCtx.ownerPubkey;

    if (await userCtx.repos.tasks.getTask(owner, body.taskId)) {
      return c.json(
        { error: 'task_exists', message: `Task ${body.taskId} already exists` },
        409,
      );
    }

    const ownerPubkey = new PublicKey(owner);
    const [pda] = deriveTaskCapabilityPda(ownerPubkey, body.taskId);
    const [vaultPda] = deriveVaultPda(pda);

    const now = Math.floor(Date.now() / 1000);
    if (body.expiry <= now) {
      return c.json(
        { error: 'invalid_expiry', message: 'expiry must be in the future' },
        400,
      );
    }
    if (body.perPaymentCapLamports > body.budgetLamports) {
      return c.json(
        { error: 'invalid_cap', message: 'per-payment cap cannot exceed budget' },
        400,
      );
    }
    const isSimulated = body.isSimulated ?? !body.txSignature;
    if (isSimulated === Boolean(body.txSignature)) {
      return c.json({ error: 'invalid_transaction_mode' }, 400);
    }
    if (!isSimulated) {
      const signatureConfirmed = await hasConfirmedSignature(userCtx, body.txSignature!);
      const matchesOnChain =
        signatureConfirmed &&
        (await taskCapabilityMatchesOnChain(userCtx, {
          owner,
          agentSigner: userCtx.agentPubkey,
          taskId: body.taskId,
          budgetLamports: body.budgetLamports,
          perPaymentCapLamports: body.perPaymentCapLamports,
          expiry: body.expiry,
          allowedWorker: body.allowedWorker,
          allowedServiceId: body.allowedServiceId,
        }));
      if (!matchesOnChain) {
        return c.json(
          {
            error: 'onchain_task_mismatch',
            message: 'confirmed Devnet task state does not match this request',
          },
          409,
        );
      }
    }

    const record = {
      owner,
      agentSigner: userCtx.agentPubkey,
      taskId: body.taskId,
      budgetLamports: body.budgetLamports,
      spentLamports: 0,
      perPaymentCapLamports: body.perPaymentCapLamports,
      expiry: body.expiry,
      status: 'active' as const,
      allowedWorker: body.allowedWorker,
      allowedServiceId: body.allowedServiceId,
      pda: pda.toBase58(),
      vaultPda: vaultPda.toBase58(),
      txSignature: body.txSignature,
      isSimulated,
      isClosed: false,
    };

    await userCtx.repos.tasks.upsertTask(owner, record, { allowOverwrite: false });
    await userCtx.audit.record('task_capability_created', null, {
      taskId: record.taskId,
      budgetLamports: record.budgetLamports,
      perPaymentCapLamports: record.perPaymentCapLamports,
      expiry: record.expiry,
      pda: record.pda,
      vaultPda: record.vaultPda,
      txSignature: record.txSignature,
      isSimulated: record.isSimulated,
    });

    return c.json({ task: record });
  });

  routes.post('/api/tasks/:taskId/payments', async (c) => {
    const userCtx = await resolveUserContext(c);
    const taskId = c.req.param('taskId');
    const tenant = await userCtx.repos.tenants.getTenant(userCtx.ownerPubkey);
    if (tenant?.frozenAt) {
      await userCtx.audit.record('tx.blocked', null, { reason: 'agent_frozen', taskId });
      return c.json(
        {
          error: 'AGENT_FROZEN',
          code: 'AGENT_FROZEN',
          message: 'agent is frozen by owner',
          remediation: AGENT_ERROR_REMEDIATION.AGENT_FROZEN,
        },
        409,
      );
    }

    const body = await parseBody(c, ExecutePaymentBody);
    const task = await userCtx.repos.tasks.getTask(userCtx.ownerPubkey, taskId);
    if (!task) return c.json({ error: 'task_not_found' }, 404);

    if (task.owner !== userCtx.ownerPubkey) {
      return c.json({ error: 'task_owner_mismatch' }, 403);
    }
    if (task.agentSigner !== userCtx.agentPubkey) {
      return c.json({ error: 'agent_signer_mismatch' }, 409);
    }
    if (task.isClosed) {
      return c.json({ error: 'payment_rejected', message: 'task is closed' }, 400);
    }
    if (await userCtx.repos.tasks.getPayment(userCtx.ownerPubkey, taskId, body.paymentId)) {
      return c.json(
        { error: 'payment_exists', message: `Payment ${body.paymentId} already exists` },
        409,
      );
    }
    if (task.allowedWorker && body.worker !== task.allowedWorker) {
      return c.json(
        {
          error: 'unauthorized_worker',
          message: `worker ${body.worker} is not allowed for this task (expected ${task.allowedWorker})`,
        },
        403,
      );
    }
    if (task.allowedServiceId && body.serviceId !== task.allowedServiceId) {
      return c.json(
        {
          error: 'unauthorized_service',
          message: `service ${body.serviceId} is not allowed for this task (expected ${task.allowedServiceId})`,
        },
        403,
      );
    }

    const now = Math.floor(Date.now() / 1000);
    const check = validateTaskTransition(
      task,
      {
        type: 'execute_payment',
        amountLamports: body.amountLamports,
        worker: body.worker,
        serviceId: body.serviceId,
      },
      now,
    );
    if (!check.valid) {
      return c.json({ error: 'payment_rejected', message: check.error }, 400);
    }

    const [taskPda] = deriveTaskCapabilityPda(new PublicKey(task.owner), task.taskId);
    const [escrowPda] = deriveEscrowPda(taskPda, body.paymentId);
    const isSimulated = task.isSimulated !== false;
    let txSignature: string | undefined;

    if (!isSimulated) {
      const mockWorker = await userCtx.runtime.getMockWorker();
      if (!mockWorker || body.worker !== mockWorker.pubkey) {
        return c.json(
          {
            error: 'unsupported_onchain_worker',
            message: 'on-chain demo payments currently require the configured mock worker signer',
          },
          400,
        );
      }
      try {
        txSignature = await submitTaskVaultInstruction(
          userCtx.connection,
          executeTaskPaymentInstruction({
            taskCapability: taskPda,
            agentSigner: userCtx.signer.publicKey,
            worker: new PublicKey(body.worker),
            paymentId: body.paymentId,
            amountLamports: body.amountLamports,
            serviceId: body.serviceId,
            requestHash: body.requestHash,
          }),
          userCtx.signer,
        );
      } catch (error) {
        console.error(
          JSON.stringify({
            event: 'task_vault.payment_failed',
            taskId,
            paymentId: body.paymentId,
            message: error instanceof Error ? error.message : String(error),
          }),
        );
        return c.json({ error: 'onchain_payment_failed' }, 502);
      }
    }

    const latestTask = (await userCtx.repos.tasks.getTask(userCtx.ownerPubkey, taskId)) ?? task;
    const updatedTask = {
      ...latestTask,
      spentLamports: latestTask.spentLamports + body.amountLamports,
    };
    await userCtx.repos.tasks.upsertTask(userCtx.ownerPubkey, updatedTask, {
      allowOverwrite: true,
    });

    const paymentRecord = {
      taskId,
      paymentId: body.paymentId,
      worker: body.worker,
      serviceId: body.serviceId,
      amountLamports: body.amountLamports,
      requestHash: body.requestHash,
      status: 'held' as const,
      escrowPda: escrowPda.toBase58(),
      txSignature,
      isSimulated,
      createdAt: new Date().toISOString(),
    };
    await userCtx.repos.tasks.upsertPayment(userCtx.ownerPubkey, paymentRecord, {
      allowOverwrite: false,
    });

    await userCtx.audit.record('task_payment_executed', null, {
      taskId,
      paymentId: body.paymentId,
      worker: body.worker,
      amountLamports: body.amountLamports,
      escrowPda: paymentRecord.escrowPda,
      txSignature: paymentRecord.txSignature,
      isSimulated: paymentRecord.isSimulated,
    });

    return c.json({ task: updatedTask, payment: paymentRecord });
  });

  routes.post('/api/tasks/:taskId/payments/:paymentId/output', async (c) => {
    const userCtx = await resolveUserContext(c);
    const taskId = c.req.param('taskId');
    const paymentId = c.req.param('paymentId');

    const tenant = await userCtx.repos.tenants.getTenant(userCtx.ownerPubkey);
    if (tenant?.frozenAt) return c.json({ error: 'AGENT_FROZEN' }, 409);

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ error: 'invalid_output' }, 400);
    }
    const parsed = DeliveryBody.safeParse(rawBody);
    if (!parsed.success) return c.json({ error: 'invalid_output' }, 400);
    const body = parsed.data;

    const task = await userCtx.repos.tasks.getTask(userCtx.ownerPubkey, taskId);
    if (!task) return c.json({ error: 'task_not_found' }, 404);
    if (task.owner !== userCtx.ownerPubkey) {
      return c.json({ error: 'task_owner_mismatch' }, 403);
    }

    const payment = await userCtx.repos.tasks.getPayment(userCtx.ownerPubkey, taskId, paymentId);
    if (!payment) return c.json({ error: 'payment_not_found' }, 404);
    if (task.isClosed || payment.status !== 'held') {
      return c.json({ error: 'already_settled' }, 400);
    }

    const check = validateTaskTransition(
      task,
      { type: 'settle_payment', paymentId },
      Math.floor(Date.now() / 1000),
    );
    if (!check.valid) {
      return c.json({ error: 'settle_rejected', message: check.error }, 400);
    }
    if (body.workerPubkey !== payment.worker) {
      return c.json({ error: 'unauthorized_worker' }, 403);
    }
    if (computeOutputHash(body.resultPayload) !== body.resultHash) {
      return c.json({ error: 'output_hash_mismatch' }, 400);
    }
    if (
      !verifyMessageSignature({
        message: `NEXUS_RECEIPT_V1:${taskId}:${paymentId}:${body.resultHash}`,
        signatureBase58: body.workerSignature,
        pubkeyBase58: payment.worker,
      })
    ) {
      return c.json({ error: 'invalid_worker_signature' }, 401);
    }

    if (payment.delivery) {
      if (payment.delivery.resultHash !== body.resultHash) {
        return c.json({ error: 'output_already_submitted' }, 409);
      }
      return c.json({ payment, reused: true });
    }

    const updatedPayment = {
      ...payment,
      delivery: {
        resultHash: body.resultHash,
        resultPayload: body.resultPayload,
        workerSignature: body.workerSignature,
        submittedAt: new Date().toISOString(),
      },
    };
    await userCtx.repos.tasks.upsertPayment(userCtx.ownerPubkey, updatedPayment, {
      allowOverwrite: true,
    });
    await userCtx.audit.record('task_output_submitted', null, {
      taskId,
      paymentId,
      resultHash: body.resultHash,
    });
    return c.json({ payment: updatedPayment, reused: false });
  });

  routes.post('/api/tasks/:taskId/payments/:paymentId/settle', async (c) => {
    const userCtx = await resolveUserContext(c);
    const taskId = c.req.param('taskId');
    const paymentId = c.req.param('paymentId');

    const tenant = await userCtx.repos.tenants.getTenant(userCtx.ownerPubkey);
    if (tenant?.frozenAt) {
      await userCtx.audit.record('tx.blocked', null, {
        reason: 'agent_frozen',
        taskId,
        paymentId,
      });
      return c.json(
        {
          error: 'AGENT_FROZEN',
          code: 'AGENT_FROZEN',
          message: 'agent is frozen by owner',
          remediation: AGENT_ERROR_REMEDIATION.AGENT_FROZEN,
        },
        409,
      );
    }

    const body = await parseBody(c, SettlePaymentBody);
    const task = await userCtx.repos.tasks.getTask(userCtx.ownerPubkey, taskId);
    if (!task) return c.json({ error: 'task_not_found' }, 404);
    if (task.owner !== userCtx.ownerPubkey) {
      return c.json({ error: 'task_owner_mismatch' }, 403);
    }
    if (task.agentSigner !== userCtx.agentPubkey) {
      return c.json({ error: 'agent_signer_mismatch' }, 409);
    }
    if (task.isClosed) return c.json({ error: 'settle_rejected' }, 400);

    const payment = await userCtx.repos.tasks.getPayment(userCtx.ownerPubkey, taskId, paymentId);
    if (!payment) return c.json({ error: 'payment_not_found' }, 404);
    if (payment.status !== 'held') {
      return c.json({ error: 'already_settled', message: `payment is ${payment.status}` }, 400);
    }
    if (body.workerPubkey !== payment.worker) {
      return c.json(
        {
          error: 'unauthorized_worker',
          message: 'worker does not match escrow recipient',
        },
        403,
      );
    }

    const canonicalReceiptMessage = `NEXUS_RECEIPT_V1:${taskId}:${paymentId}:${body.resultHash}`;
    if (
      !verifyMessageSignature({
        message: canonicalReceiptMessage,
        signatureBase58: body.workerSignature,
        pubkeyBase58: body.workerPubkey,
      })
    ) {
      return c.json(
        {
          error: 'invalid_worker_signature',
          message: 'worker signature verification failed',
        },
        401,
      );
    }

    if (!payment.delivery) {
      return c.json({ error: 'output_not_submitted' }, 409);
    }
    if (
      payment.delivery.resultHash !== body.resultHash ||
      computeOutputHash(payment.delivery.resultPayload) !== body.resultHash
    ) {
      return c.json({ error: 'output_hash_mismatch' }, 409);
    }
    if (!body.ownerSignature) {
      return c.json({ error: 'owner_acceptance_required' }, 403);
    }

    const now = Math.floor(Date.now() / 1000);
    const heldPayments = (await userCtx.repos.tasks.getPayments(userCtx.ownerPubkey, taskId)).filter(
      (p) => p.status === 'held',
    );
    const remainingPending = Math.max(0, heldPayments.length - 1);
    const check = validateTaskTransition(
      task,
      { type: 'settle_payment', paymentId, remainingPendingEscrows: remainingPending },
      now,
    );
    if (!check.valid) {
      return c.json({ error: 'settle_rejected', message: check.error }, 400);
    }

    const [taskPda] = deriveTaskCapabilityPda(new PublicKey(task.owner), task.taskId);
    const [escrowPda] = deriveEscrowPda(taskPda, paymentId);
    const [receiptPda] = deriveReceiptPda(taskPda, paymentId);
    const acceptanceMessage = computeTaskAcceptanceMessage({
      taskCapability: taskPda,
      escrow: escrowPda,
      requestHash: payment.requestHash,
      resultHash: body.resultHash,
      amountLamports: payment.amountLamports,
    });
    if (
      !verifyMessageSignature({
        message: acceptanceMessage,
        signatureBase58: body.ownerSignature,
        pubkeyBase58: task.owner,
      })
    ) {
      return c.json({ error: 'invalid_owner_acceptance' }, 401);
    }

    const isSimulated = task.isSimulated !== false;
    let txSignature: string | undefined;
    if (!isSimulated) {
      const mockWorker = await userCtx.runtime.getMockWorker();
      if (!mockWorker || mockWorker.pubkey !== payment.worker) {
        return c.json(
          {
            error: 'unsupported_onchain_worker',
            message: 'only the configured mock worker can sign on-chain demo settlements',
          },
          400,
        );
      }
      try {
        const [receiptRent, systemAccountRent, workerLamports] = await Promise.all([
          userCtx.connection.getMinimumBalanceForRentExemption(TASK_RECEIPT_ACCOUNT_SIZE),
          userCtx.connection.getMinimumBalanceForRentExemption(0),
          userCtx.connection.getBalance(mockWorker.keypair.publicKey, 'confirmed'),
        ]);
        const instructions: TransactionInstruction[] = [];
        const topUp = receiptRent + systemAccountRent - workerLamports;
        if (topUp > 0) {
          instructions.push(
            SystemProgram.transfer({
              fromPubkey: userCtx.signer.publicKey,
              toPubkey: mockWorker.keypair.publicKey,
              lamports: topUp,
            }),
          );
        }
        instructions.push(
          Ed25519Program.createInstructionWithPublicKey({
            publicKey: new PublicKey(task.owner).toBytes(),
            message: encoder.encode(acceptanceMessage),
            signature: bs58.decode(body.ownerSignature),
          }),
        );
        instructions.push(
          settleAcceptedOutputInstruction({
            taskCapability: taskPda,
            escrow: escrowPda,
            paymentId,
            worker: mockWorker.keypair.publicKey,
            agentSigner: new PublicKey(task.agentSigner),
            resultHash: body.resultHash,
          }),
        );
        txSignature = await submitTaskVaultInstruction(
          userCtx.connection,
          instructions,
          userCtx.signer,
          [mockWorker.keypair],
        );
      } catch (error) {
        console.error(
          JSON.stringify({
            event: 'task_vault.settlement_failed',
            taskId,
            paymentId,
            message: error instanceof Error ? error.message : String(error),
          }),
        );
        return c.json({ error: 'onchain_settlement_failed' }, 502);
      }
    }

    const settledPayment = { ...payment, status: 'settled' as const, txSignature, isSimulated };
    await userCtx.repos.tasks.upsertPayment(userCtx.ownerPubkey, settledPayment, {
      allowOverwrite: true,
    });

    const receiptRecord = {
      taskId,
      paymentId,
      worker: payment.worker,
      serviceId: payment.serviceId,
      requestHash: payment.requestHash,
      resultHash: body.resultHash,
      amountLamports: payment.amountLamports,
      settledAt: now,
      receiptPda: receiptPda.toBase58(),
      txSignature,
      isSimulated,
      acceptedBy: task.owner,
      ownerSignature: body.ownerSignature,
    };
    await userCtx.repos.tasks.upsertReceipt(userCtx.ownerPubkey, receiptRecord, {
      allowOverwrite: false,
    });

    const latestTask = (await userCtx.repos.tasks.getTask(userCtx.ownerPubkey, taskId)) ?? task;
    const heldAfterSettle = (
      await userCtx.repos.tasks.getPayments(userCtx.ownerPubkey, taskId)
    ).filter((p) => p.status === 'held').length;
    const next = validateTaskTransition(
      latestTask,
      { type: 'settle_payment', paymentId, remainingPendingEscrows: heldAfterSettle },
      now,
    );
    if (next.nextStatus && next.nextStatus !== 'closed' && next.nextStatus !== latestTask.status) {
      await userCtx.repos.tasks.upsertTask(
        userCtx.ownerPubkey,
        { ...latestTask, status: next.nextStatus },
        { allowOverwrite: true },
      );
    }

    await userCtx.audit.record('task_payment_settled', null, {
      taskId,
      paymentId,
      worker: payment.worker,
      amountLamports: payment.amountLamports,
      resultHash: body.resultHash,
      receiptPda: receiptRecord.receiptPda,
      txSignature: receiptRecord.txSignature,
      isSimulated: receiptRecord.isSimulated,
    });

    return c.json({ payment: settledPayment, receipt: receiptRecord });
  });

  routes.post('/api/tasks/:taskId/revoke', async (c) => {
    const userCtx = await resolveUserContext(c);
    const taskId = c.req.param('taskId');
    const body = await parseBody(
      c,
      z.object({ txSignature: z.string().trim().min(32).optional() }),
      { allowEmpty: true },
    );

    const task = await userCtx.repos.tasks.getTask(userCtx.ownerPubkey, taskId);
    if (!task) return c.json({ error: 'task_not_found' }, 404);
    if (task.status === 'revoked') return c.json({ task });

    if (task.isSimulated === false) {
      if (!body.txSignature || !(await hasConfirmedSignature(userCtx, body.txSignature))) {
        return c.json({ error: 'revoke_not_confirmed' }, 409);
      }
      const [taskPda] = deriveTaskCapabilityPda(new PublicKey(task.owner), task.taskId);
      const account = await userCtx.connection.getAccountInfo(taskPda, 'confirmed');
      if (
        !account ||
        !account.owner.equals(TASK_VAULT_PROGRAM_PUBKEY) ||
        account.data.length <= 136 ||
        account.data[136] !== 2
      ) {
        return c.json({ error: 'onchain_task_not_revoked' }, 409);
      }
    }

    const now = Math.floor(Date.now() / 1000);
    const check = validateTaskTransition(task, { type: 'revoke' }, now);
    if (!check.valid) {
      return c.json({ error: 'revoke_rejected', message: check.error }, 400);
    }

    const latest = (await userCtx.repos.tasks.getTask(userCtx.ownerPubkey, taskId)) ?? task;
    const updated = { ...latest, status: 'revoked' as const };
    await userCtx.repos.tasks.upsertTask(userCtx.ownerPubkey, updated, { allowOverwrite: true });
    await userCtx.audit.record('task_revoked', null, { taskId });
    return c.json({ task: updated });
  });

  routes.post('/api/tasks/:taskId/receipts/:paymentId/close', async (c) => {
    const userCtx = await resolveUserContext(c);
    const taskId = c.req.param('taskId');
    const paymentId = c.req.param('paymentId');
    const body = await parseBody(c, z.object({ txSignature: z.string().trim().min(32) }));

    const task = await userCtx.repos.tasks.getTask(userCtx.ownerPubkey, taskId);
    if (!task) return c.json({ error: 'task_not_found' }, 404);
    if (task.isSimulated !== false) return c.json({ error: 'task_is_simulated' }, 409);

    const receipt = await userCtx.repos.tasks.getReceipt(userCtx.ownerPubkey, taskId, paymentId);
    if (!receipt) return c.json({ error: 'receipt_not_found' }, 404);
    if (receipt.isClosed) return c.json({ receipt });
    if (!(await hasConfirmedSignature(userCtx, body.txSignature))) {
      return c.json({ error: 'receipt_close_not_confirmed' }, 409);
    }

    const [taskPda] = deriveTaskCapabilityPda(new PublicKey(task.owner), task.taskId);
    const [receiptPda] = deriveReceiptPda(taskPda, paymentId);
    if (await userCtx.connection.getAccountInfo(receiptPda, 'confirmed')) {
      return c.json({ error: 'onchain_receipt_not_closed' }, 409);
    }

    const updatedReceipt = { ...receipt, isClosed: true, closeTxSignature: body.txSignature };
    await userCtx.repos.tasks.upsertReceipt(userCtx.ownerPubkey, updatedReceipt, {
      allowOverwrite: true,
    });
    await userCtx.audit.record('task_receipt_rent_reclaimed', null, {
      taskId,
      paymentId,
      receiptPda: receiptPda.toBase58(),
      txSignature: body.txSignature,
    });
    return c.json({ receipt: updatedReceipt });
  });

  routes.post('/api/tasks/:taskId/refund', async (c) => {
    const userCtx = await resolveUserContext(c);
    const taskId = c.req.param('taskId');
    const body = await parseBody(
      c,
      z.object({ txSignature: z.string().trim().min(32).optional() }),
      { allowEmpty: true },
    );

    const task = await userCtx.repos.tasks.getTask(userCtx.ownerPubkey, taskId);
    if (!task) return c.json({ error: 'task_not_found' }, 404);
    if (task.isClosed) {
      return c.json({
        task,
        refundedLamports: Math.max(0, task.budgetLamports - task.spentLamports),
      });
    }

    const pending = (await userCtx.repos.tasks.getPayments(userCtx.ownerPubkey, taskId)).filter(
      (p) => p.status === 'held',
    );
    if (pending.length > 0) {
      return c.json(
        {
          error: 'pending_escrows_exist',
          message: `cannot refund and close task while ${pending.length} escrow(s) are still held`,
        },
        409,
      );
    }

    const now = Math.floor(Date.now() / 1000);
    const check = validateTaskTransition(task, { type: 'refund_and_close' }, now);
    if (!check.valid) {
      return c.json({ error: 'refund_rejected', message: check.error }, 400);
    }

    if (task.isSimulated === false) {
      if (!body.txSignature || !(await hasConfirmedSignature(userCtx, body.txSignature))) {
        return c.json({ error: 'refund_not_confirmed' }, 409);
      }
      const [taskPda] = deriveTaskCapabilityPda(new PublicKey(task.owner), task.taskId);
      const [vaultPda] = deriveVaultPda(taskPda);
      const [taskAccount, vaultAccount] = await Promise.all([
        userCtx.connection.getAccountInfo(taskPda, 'confirmed'),
        userCtx.connection.getAccountInfo(vaultPda, 'confirmed'),
      ]);
      if (taskAccount || vaultAccount) {
        return c.json({ error: 'onchain_task_not_closed' }, 409);
      }
    }

    const latestTask = (await userCtx.repos.tasks.getTask(userCtx.ownerPubkey, taskId)) ?? task;
    const remainingLamports = Math.max(0, latestTask.budgetLamports - latestTask.spentLamports);
    const updated = { ...latestTask, status: 'completed' as const, isClosed: true };
    await userCtx.repos.tasks.upsertTask(userCtx.ownerPubkey, updated, { allowOverwrite: true });
    await userCtx.audit.record('task_refunded_and_closed', null, {
      taskId,
      refundedLamports: remainingLamports,
    });

    return c.json({ task: updated, refundedLamports: remainingLamports });
  });

  routes.post('/api/tasks/mock-service/run', async (c) => {
    const runtime = getRuntime(c);
    const mockWorker = await runtime.getMockWorker();
    if (!mockWorker) {
      return c.json(
        { error: 'mock_worker_disabled', message: 'Mock worker is disabled on this environment.' },
        503,
      );
    }

    const body = await parseBody(c, MockServiceBody);
    const workerPubkey = mockWorker.pubkey;

    const requestHash = computeReceiptHash({
      taskId: body.taskId,
      paymentId: body.paymentId,
      worker: workerPubkey,
      serviceId: body.serviceId,
      requestHash: JSON.stringify(body.payload),
      resultHash: 'evaluating',
      amountLamports: 0,
    });
    const resultPayload = {
      status: 'completed',
      serviceId: body.serviceId,
      evaluatedAt: new Date().toISOString(),
      outputSummary: `Service ${body.serviceId} executed computation successfully`,
    };
    const resultHash = computeOutputHash(resultPayload);

    const canonicalReceiptMessage = `NEXUS_RECEIPT_V1:${body.taskId}:${body.paymentId}:${resultHash}`;
    const signatureBytes = nacl.sign.detached(
      encoder.encode(canonicalReceiptMessage),
      mockWorker.keypair.secretKey,
    );
    const workerSignature = bs58.encode(signatureBytes);

    return c.json({
      serviceId: body.serviceId,
      workerPubkey,
      workerSignature,
      requestHash,
      resultHash,
      resultPayload,
    });
  });

  return routes;
}
