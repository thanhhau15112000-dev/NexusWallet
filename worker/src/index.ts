import { createApp } from './app.js';
import { handleScheduled } from './cron.js';
import { handleQueue } from './queue.js';

export { createApp } from './app.js';
export { handleScheduled } from './cron.js';
export { handleQueue } from './queue.js';
export * from './jobs.js';
export * from './db/index.js';

const app = createApp();

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Response | Promise<Response> {
    return app.fetch(request, env, ctx);
  },
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    await handleScheduled(controller, env, ctx);
  },
  async queue(batch: MessageBatch<unknown>, env: Env, ctx: ExecutionContext): Promise<void> {
    await handleQueue(batch, env, ctx);
  },
} satisfies ExportedHandler<Env>;
