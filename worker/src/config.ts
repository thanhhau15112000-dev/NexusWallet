import { z } from 'zod';
import { PubkeySchema } from '@nexus/shared';
import type { WorkerSecrets } from './db/types.js';

export const LOCAL_ORIGIN_REGEX = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
export const CHROME_EXTENSION_ORIGIN = /^chrome-extension:\/\/[a-p]{32}$/i;

const BLOCKED_RPC_CLUSTER_RE = /(mainnet|testnet)/i;

/**
 * Devnet-only guard: allows official Solana Devnet or Cloudflare-compatible Devnet
 * RPC providers (e.g. Helius, QuickNode, Alchemy) over HTTPS, while rejecting
 * non-HTTPS, embedded credentials, and any Mainnet/Testnet URLs.
 */
export function isAllowedDevnetRpcUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) {
      return false;
    }
    const hostAndPath = `${url.hostname}${url.pathname}`;
    return !BLOCKED_RPC_CLUSTER_RE.test(hostAndPath);
  } catch {
    return false;
  }
}

/** Strips query parameters (e.g. `?api-key=...`) before exposing the RPC URL to clients. */
export function sanitizeRpcUrl(value: string): string {
  const url = new URL(value);
  return `${url.origin}${url.pathname}`;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

const WorkerEnvSchema = z.object({
  APP_ENV: z.enum(['staging', 'production']).default('production'),
  SOLANA_CLUSTER: z.literal('devnet').default('devnet'),
  SOLANA_RPC_URL: z.string().url().default('https://api.devnet.solana.com'),
  SOLANA_RPC_URL_SECRET: z.string().trim().default(''),
  AGENT_ID: z.string().min(1).default('agent-001'),
  MODEL_MODE: z.enum(['auto', 'mock']).default('auto'),
  GROQ_MODEL: z.string().trim().default('openai/gpt-oss-120b'),
  SEED_CAP_PER_DAY: z.coerce.number().int().min(0).default(50),
  APPROVAL_TTL_SECONDS: z.coerce.number().int().positive().default(300),
  AUTH_SESSION_TTL_SECONDS: z.coerce.number().int().min(300).max(28_800).default(1800),
  MAX_REQUESTS_KEPT: z.coerce.number().int().positive().default(200),
  ENABLE_MASTER_FUNDER: z.string().default('true'),
  ENABLE_MOCK_WORKER: z.string().default('false'),
  WEB_ORIGIN: z.string().default('https://purseri.com'),
  GROQ_API_KEY: z.string().trim().default(''),
  SESSION_COOKIE_SECRET: z.string().default(''),
  KEYSTORE_MASTER_KEY: z.string().default(''),
  AUDIT_MASTER_KEY: z.string().default(''),
  ADMIN_PUBKEY: z.string().trim().default(''),
  ALLOWED_OWNERS: z.string().trim().default(''),
  GIT_COMMIT: z.string().trim().optional(),
});

export type WorkerConfig = {
  APP_ENV: 'staging' | 'production';
  SOLANA_CLUSTER: 'devnet';
  SOLANA_RPC_URL: string;
  publicRpcUrl: string;
  AGENT_ID: string;
  MODEL_MODE: 'auto' | 'mock';
  GROQ_MODEL: string;
  GROQ_API_KEY: string;
  SEED_CAP_PER_DAY: number;
  APPROVAL_TTL_SECONDS: number;
  AUTH_SESSION_TTL_SECONDS: number;
  MAX_REQUESTS_KEPT: number;
  ENABLE_MASTER_FUNDER: boolean;
  ENABLE_MOCK_WORKER: boolean;
  allowedOrigins: string[];
  adminPubkey: string;
  allowedOwners: string[];
  sessionCookieSecret: string;
  keystoreMasterKey: string;
  auditMasterKey: string;
  authRequired: true;
  GIT_COMMIT: string | null;
};

export function loadWorkerConfig(env: Env & WorkerSecrets & { GIT_COMMIT?: string }): WorkerConfig {
  const parsed = WorkerEnvSchema.parse(env);

  const effectiveRpcUrl = parsed.SOLANA_RPC_URL_SECRET || parsed.SOLANA_RPC_URL;
  if (!isAllowedDevnetRpcUrl(effectiveRpcUrl)) {
    throw new ConfigError(
      'only HTTPS Devnet RPC URLs are supported (mainnet/testnet endpoints are rejected)',
    );
  }

  if (parsed.ADMIN_PUBKEY && !PubkeySchema.safeParse(parsed.ADMIN_PUBKEY).success) {
    throw new ConfigError('ADMIN_PUBKEY must be a valid Solana address');
  }

  const allowedOrigins = parsed.WEB_ORIGIN.split(',')
    .map((o) => o.trim())
    .filter(Boolean);

  const allowedOwners = parsed.ALLOWED_OWNERS
    ? parsed.ALLOWED_OWNERS.split(',')
        .map((p) => p.trim())
        .filter(Boolean)
    : [];

  return {
    APP_ENV: parsed.APP_ENV,
    SOLANA_CLUSTER: parsed.SOLANA_CLUSTER,
    SOLANA_RPC_URL: effectiveRpcUrl,
    publicRpcUrl: sanitizeRpcUrl(effectiveRpcUrl),
    AGENT_ID: parsed.AGENT_ID,
    MODEL_MODE: parsed.MODEL_MODE,
    GROQ_MODEL: parsed.GROQ_MODEL,
    GROQ_API_KEY: parsed.GROQ_API_KEY,
    SEED_CAP_PER_DAY: parsed.SEED_CAP_PER_DAY,
    APPROVAL_TTL_SECONDS: parsed.APPROVAL_TTL_SECONDS,
    AUTH_SESSION_TTL_SECONDS: parsed.AUTH_SESSION_TTL_SECONDS,
    MAX_REQUESTS_KEPT: parsed.MAX_REQUESTS_KEPT,
    ENABLE_MASTER_FUNDER: parsed.ENABLE_MASTER_FUNDER === 'true',
    ENABLE_MOCK_WORKER: parsed.ENABLE_MOCK_WORKER === 'true',
    allowedOrigins,
    adminPubkey: parsed.ADMIN_PUBKEY || 'GePDtss1nywz1RZcS2tvcRwKCkh8J3HdamfhWAkDrard',
    allowedOwners,
    sessionCookieSecret: parsed.SESSION_COOKIE_SECRET,
    keystoreMasterKey: parsed.KEYSTORE_MASTER_KEY,
    auditMasterKey: parsed.AUDIT_MASTER_KEY,
    authRequired: true,
    GIT_COMMIT: parsed.GIT_COMMIT || null,
  };
}

export function requireSessionCookieSecret(config: WorkerConfig): string {
  if (!config.sessionCookieSecret || config.sessionCookieSecret.length < 16) {
    throw new ConfigError('SESSION_COOKIE_SECRET is not configured');
  }
  return config.sessionCookieSecret;
}

export function requireKeystoreMasterKey(config: WorkerConfig): string {
  if (!config.keystoreMasterKey || config.keystoreMasterKey.length < 16) {
    throw new ConfigError('KEYSTORE_MASTER_KEY is not configured');
  }
  return config.keystoreMasterKey;
}

export function requireAuditMasterKey(config: WorkerConfig): string {
  if (!config.auditMasterKey || config.auditMasterKey.length < 16) {
    throw new ConfigError('AUDIT_MASTER_KEY is not configured');
  }
  return config.auditMasterKey;
}
