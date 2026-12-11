import { AuditRepository } from './audit-repo.js';
import { RateLimitRepository } from './rate-limit-repo.js';
import { RequestRepository } from './request-repo.js';
import { SeedRepository } from './seed-repo.js';
import { SessionRepository } from './session-repo.js';
import { TaskRepository } from './task-repo.js';
import { TenantRepository } from './tenant-repo.js';

export * from './types.js';
export { AuditRepository, GENESIS_PREV_HASH } from './audit-repo.js';
export { RateLimitRepository } from './rate-limit-repo.js';
export { RequestRepository, type StaleInFlightRequest } from './request-repo.js';
export { SeedRepository, type ReserveSeedResult } from './seed-repo.js';
export { SessionRepository } from './session-repo.js';
export { TaskRepository, type UpsertOptions } from './task-repo.js';
export {
  TenantRepository,
  type PolicyUpdateInput,
  type SystemKeystoreRecord,
} from './tenant-repo.js';

export type Repositories = {
  tenants: TenantRepository;
  requests: RequestRepository;
  tasks: TaskRepository;
  audit: AuditRepository;
  sessions: SessionRepository;
  seeds: SeedRepository;
  rateLimits: RateLimitRepository;
};

export function createRepositories(db: D1Database): Repositories {
  return {
    tenants: new TenantRepository(db),
    requests: new RequestRepository(db),
    tasks: new TaskRepository(db),
    audit: new AuditRepository(db),
    sessions: new SessionRepository(db),
    seeds: new SeedRepository(db),
    rateLimits: new RateLimitRepository(db),
  };
}
