import { createRepositories } from './db/index.js';
import type { PurseriJob } from './jobs.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const STALE_IN_FLIGHT_MS = 2 * 60 * 1000;

export type ScheduledSummary = {
  expiredApprovals: number;
  prunedChallenges: number;
  prunedSessions: number;
  expiredTasks: number;
  prunedSeeds: number;
  prunedRateLimits: number;
  enqueuedReconciliations: number;
};

export async function handleScheduled(
  controller: ScheduledController,
  env: Env,
  _ctx: ExecutionContext,
): Promise<ScheduledSummary> {
  const nowMs = controller.scheduledTime || Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const nowSeconds = Math.floor(nowMs / 1000);
  const staleBeforeIso = new Date(nowMs - STALE_IN_FLIGHT_MS).toISOString();
  const repos = createRepositories(env.DB);

  const [
    expiredApprovals,
    sessionPrune,
    expiredTasks,
    prunedSeeds,
    prunedRateLimits,
    staleInFlight,
  ] = await Promise.all([
    repos.requests.expirePendingApprovals(nowIso),
    repos.sessions.pruneExpired(nowMs),
    repos.tasks.expireOverdueTasks(nowSeconds),
    repos.seeds.pruneExpired(nowMs - DAY_MS),
    repos.rateLimits.pruneExpired(nowMs),
    repos.requests.listStaleInFlightWithSignature(staleBeforeIso, 50),
  ]);

  let enqueuedReconciliations = 0;
  if (staleInFlight.length > 0) {
    const messages = staleInFlight.map((item) => ({
      body: {
        type: 'tx.reconcile',
        ownerPubkey: item.ownerPubkey,
        requestId: item.requestId,
        txSignature: item.txSignature,
        enqueuedAt: nowIso,
      } satisfies PurseriJob,
    }));
    await env.JOBS_QUEUE.sendBatch(messages);
    enqueuedReconciliations = messages.length;
  }

  const summary: ScheduledSummary = {
    expiredApprovals,
    prunedChallenges: sessionPrune.challengesDeleted,
    prunedSessions: sessionPrune.sessionsDeleted,
    expiredTasks,
    prunedSeeds,
    prunedRateLimits,
    enqueuedReconciliations,
  };

  console.log(
    JSON.stringify({
      event: 'cron.completed',
      cron: controller.cron,
      scheduledAt: nowIso,
      env: env.APP_ENV,
      ...summary,
    }),
  );

  return summary;
}
