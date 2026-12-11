import {
  DEFAULT_DAILY_WINDOW_MS,
  type AuditEntryView,
  type Policy,
} from '@nexus/shared';
import {
  createConnection,
  keypairFromSecret,
  type Connection,
  type Keypair,
} from './chain.js';
import {
  loadWorkerConfig,
  requireAuditMasterKey,
  requireKeystoreMasterKey,
  type WorkerConfig,
} from './config.js';
import {
  createSealer,
  generateEd25519Keypair,
  openSecretKey,
  sealSecretKey,
} from './crypto.js';
import { createRepositories, type Repositories } from './db/index.js';
import type { WorkerSecrets } from './db/types.js';
import { createModelPipeline, type ModelPipeline } from './model/index.js';

export type AuditHandle = {
  record: (event: string, requestId: string | null, detail: unknown) => Promise<void>;
  list: (limit?: number, reveal?: boolean) => Promise<AuditEntryView[]>;
  verifyIntegrity: () => ReturnType<Repositories['audit']['verifyIntegrity']>;
};

export type UserContext = {
  runtime: WorkerRuntime;
  config: WorkerConfig;
  repos: Repositories;
  connection: Connection;
  model: ModelPipeline;
  ownerPubkey: string;
  agentPubkey: string;
  signer: Keypair;
  audit: AuditHandle;
  getPolicy: () => Promise<Policy>;
  pruneRequests: () => Promise<number>;
};

export type WorkerRuntime = {
  env: Env & WorkerSecrets;
  config: WorkerConfig;
  repos: Repositories;
  connection: Connection;
  model: ModelPipeline;
  getMasterFunder: () => Promise<{ keypair: Keypair; pubkey: string } | null>;
  getMockWorker: () => Promise<{ keypair: Keypair; pubkey: string } | null>;
  getUserContext: (ownerPubkey: string) => Promise<UserContext>;
  getExistingUserContext: (ownerPubkey: string) => Promise<UserContext | null>;
};

const encoder = new TextEncoder();

export function createWorkerRuntime(env: Env & WorkerSecrets): WorkerRuntime {
  const config = loadWorkerConfig(env);
  const repos = createRepositories(env.DB);
  const connection = createConnection(config.SOLANA_RPC_URL);
  const model = createModelPipeline(config);
  const userCache = new Map<string, Promise<UserContext>>();
  let masterFunderPromise: Promise<{ keypair: Keypair; pubkey: string } | null> | null = null;
  let mockWorkerPromise: Promise<{ keypair: Keypair; pubkey: string } | null> | null = null;

  function buildAuditHandle(ownerPubkey: string): AuditHandle {
    let sealer: ReturnType<typeof createSealer> | null = null;
    const getSealer = () => {
      if (!sealer) {
        sealer = createSealer(
          requireAuditMasterKey(config),
          encoder.encode(`purseri-audit:${ownerPubkey}`),
          'purseri-audit-v1',
        );
      }
      return sealer;
    };

    return {
      async record(event, requestId, detail) {
        const sealed = await getSealer().seal(detail);
        await repos.audit.append(ownerPubkey, { requestId, event, sealed });
      },
      async list(limit = 100, reveal = true) {
        const entries = await repos.audit.list(ownerPubkey, limit);
        const activeSealer = reveal ? getSealer() : null;
        return Promise.all(
          entries.map(async (entry) => {
            let detail: unknown = null;
            if (activeSealer) {
              try {
                detail = await activeSealer.open(entry.sealed);
              } catch {
                detail = {
                  error: 'cannot decrypt: audit key changed since this entry was written',
                };
              }
            }
            return {
              id: entry.id,
              at: entry.at,
              requestId: entry.requestId,
              event: entry.event,
              sealed: entry.sealed,
              prevHash: entry.prevHash,
              hash: entry.hash,
              detail,
            };
          }),
        );
      },
      verifyIntegrity() {
        return repos.audit.verifyIntegrity(ownerPubkey);
      },
    };
  }

  async function loadUserContext(ownerPubkey: string): Promise<UserContext> {
    const masterKey = requireKeystoreMasterKey(config);
    const { tenant, created } = await repos.tenants.ensureTenant({
      ownerPubkey,
      agentId: config.AGENT_ID,
      seedOwnerRecipient: true,
      createKeystore: async () => {
        const pair = generateEd25519Keypair();
        const keystore = await sealSecretKey(masterKey, pair.secretKey);
        return { agentPubkey: pair.publicKey, keystore };
      },
    });

    const secretKey = await openSecretKey(masterKey, tenant.keystore, tenant.agentPubkey);
    const signer = keypairFromSecret(secretKey);
    const audit = buildAuditHandle(ownerPubkey);

    if (created) {
      await audit.record('agent.keypair_created', null, {
        publicKey: tenant.agentPubkey,
        owner: ownerPubkey,
      });
    }

    return {
      runtime,
      config,
      repos,
      connection,
      model,
      ownerPubkey,
      agentPubkey: tenant.agentPubkey,
      signer,
      audit,
      async getPolicy() {
        const policy = await repos.tenants.getPolicy(ownerPubkey);
        if (!policy) {
          throw new Error(`Policy missing for owner '${ownerPubkey}'`);
        }
        return policy;
      },
      pruneRequests() {
        const cutoffIso = new Date(Date.now() - DEFAULT_DAILY_WINDOW_MS).toISOString();
        return repos.requests.pruneOldRequests(ownerPubkey, config.MAX_REQUESTS_KEPT, cutoffIso);
      },
    };
  }

  const runtime: WorkerRuntime = {
    env,
    config,
    repos,
    connection,
    model,
    getMasterFunder() {
      if (!config.ENABLE_MASTER_FUNDER) return Promise.resolve(null);
      if (!masterFunderPromise) {
        masterFunderPromise = (async () => {
          const masterKey = requireKeystoreMasterKey(config);
          const record = await repos.tenants.ensureSystemKeystore('master_funder', async () => {
            const pair = generateEd25519Keypair();
            const keystore = await sealSecretKey(masterKey, pair.secretKey);
            return { publicKey: pair.publicKey, keystore };
          });
          const secretKey = await openSecretKey(masterKey, record.keystore, record.publicKey);
          return { keypair: keypairFromSecret(secretKey), pubkey: record.publicKey };
        })();
      }
      return masterFunderPromise;
    },
    getMockWorker() {
      if (!config.ENABLE_MOCK_WORKER) return Promise.resolve(null);
      if (!mockWorkerPromise) {
        mockWorkerPromise = (async () => {
          const masterKey = requireKeystoreMasterKey(config);
          const record = await repos.tenants.ensureSystemKeystore('mock_worker', async () => {
            const pair = generateEd25519Keypair();
            const keystore = await sealSecretKey(masterKey, pair.secretKey);
            return { publicKey: pair.publicKey, keystore };
          });
          const secretKey = await openSecretKey(masterKey, record.keystore, record.publicKey);
          return { keypair: keypairFromSecret(secretKey), pubkey: record.publicKey };
        })();
      }
      return mockWorkerPromise;
    },
    getUserContext(ownerPubkey) {
      let pending = userCache.get(ownerPubkey);
      if (!pending) {
        pending = loadUserContext(ownerPubkey);
        userCache.set(ownerPubkey, pending);
      }
      return pending;
    },
    async getExistingUserContext(ownerPubkey) {
      const exists = await repos.tenants.tenantExists(ownerPubkey);
      if (!exists) return null;
      return runtime.getUserContext(ownerPubkey);
    },
  };

  return runtime;
}
