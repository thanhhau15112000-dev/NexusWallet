import { createRepositories } from './db/index.js';
import { PurseriJobSchema } from './jobs.js';

export async function handleQueue(
  batch: MessageBatch<unknown>,
  env: Env,
  _ctx: ExecutionContext,
): Promise<void> {
  const repos = createRepositories(env.DB);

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
          console.log(
            JSON.stringify({
              event: 'queue.job_processed',
              jobType: job.type,
              messageId: message.id,
              ownerPubkey: job.ownerPubkey,
              requestId: job.requestId,
              found: Boolean(req),
              status: req?.status ?? null,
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
