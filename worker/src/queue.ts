import { checkTransactionStatus, createConnection, explorerTxUrl } from './chain.js';
import { loadWorkerConfig } from './config.js';
import { createRepositories } from './db/index.js';
import type { WorkerSecrets } from './db/types.js';
import { PurseriJobSchema } from './jobs.js';

export async function handleQueue(
  batch: MessageBatch<unknown>,
  env: Env,
  _ctx: ExecutionContext,
): Promise<void> {
  const repos = createRepositories(env.DB);
  const config = loadWorkerConfig(env as Env & WorkerSecrets);
  const connection = createConnection(config.SOLANA_RPC_URL);

  for (const message of batch.messages) {
    const parsed = PurseriJobSchema.safeParse(message.body);
    if (!parsed.success) {
      console.warn(
        JSON.stringify({
          event: 'queue.invalid_payload',
          queue: batch.queue,
          messageId: message.id,
          issues: parsed.error.issues,
        }),
      );
      message.ack();
      continue;
    }

    const job = parsed.data;
    try {
      switch (job.type) {
        case 'tx.reconcile': {
          const req = await repos.requests.getRequest(job.ownerPubkey, job.requestId);
          let reconciledStatus = req?.status ?? null;
          if (
            req &&
            (req.status === 'approved' || req.status === 'auto_approved') &&
            req.execution?.signature
          ) {
            const chainStatus = await checkTransactionStatus(connection, req.execution.signature);
            if (chainStatus.state === 'confirmed') {
              await repos.requests.putRequest(job.ownerPubkey, {
                ...req,
                status: 'confirmed',
                execution: {
                  ...req.execution,
                  explorerUrl: explorerTxUrl(req.execution.signature, 'devnet'),
                  confirmedAt: new Date().toISOString(),
                  slot: chainStatus.slot,
                },
              });
              reconciledStatus = 'confirmed';
            } else if (chainStatus.state === 'failed') {
              await repos.requests.putRequest(job.ownerPubkey, {
                ...req,
                status: 'failed',
                error: { code: 'execution_failed', message: chainStatus.reason },
              });
              reconciledStatus = 'failed';
            }
          }
          console.log(
            JSON.stringify({
              event: 'queue.job_processed',
              jobType: job.type,
              messageId: message.id,
              ownerPubkey: job.ownerPubkey,
              requestId: job.requestId,
              found: Boolean(req),
              status: reconciledStatus,
            }),
          );
          break;
        }
        case 'task.expire_check': {
          const task = await repos.tasks.getTask(job.ownerPubkey, job.taskId);
          console.log(
            JSON.stringify({
              event: 'queue.job_processed',
              jobType: job.type,
              messageId: message.id,
              ownerPubkey: job.ownerPubkey,
              taskId: job.taskId,
              found: Boolean(task),
              status: task?.status ?? null,
            }),
          );
          break;
        }
        case 'audit.verify': {
          const verification = await repos.audit.verifyIntegrity(job.ownerPubkey);
          console.log(
            JSON.stringify({
              event: 'queue.job_processed',
              jobType: job.type,
              messageId: message.id,
              ownerPubkey: job.ownerPubkey,
              valid: verification.valid,
              checkedCount: verification.checkedCount,
              reason: verification.reason ?? null,
            }),
          );
          break;
        }
      }
      message.ack();
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : 'unexpected queue error';
      console.error(
        JSON.stringify({
          event: 'queue.job_error',
          jobType: job.type,
          messageId: message.id,
          attempts: message.attempts,
          message: errorMessage,
        }),
      );
      message.retry();
    }
  }
}
