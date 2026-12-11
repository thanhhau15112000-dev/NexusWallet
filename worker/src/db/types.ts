import { z } from 'zod';
import { PubkeySchema, type AuditEntry } from '@nexus/shared';

export const SealedKeystoreSchema = z.object({
  version: z.number().int().positive().default(1),
  salt: z.string().min(1),
  iv: z.string().min(1),
  tag: z.string().min(1),
  ciphertext: z.string().min(1),
});

export type SealedKeystore = z.infer<typeof SealedKeystoreSchema>;

export const PendingInitialFundingSchema = z.object({
  signature: z.string().min(1),
  serializedTransaction: z.string().min(1),
  blockhash: z.string().min(1),
  lastValidBlockHeight: z.number().int().nonnegative(),
  recipientPubkey: PubkeySchema,
  amountLamports: z.number().int().positive(),
});

export type PendingInitialFunding = z.infer<typeof PendingInitialFundingSchema>;

export type TenantRecord = {
  ownerPubkey: string;
  agentId: string;
  agentPubkey: string;
  keystore: SealedKeystore;
  frozenAt: string | null;
  claimedInitialFunding: boolean;
  pendingInitialFunding: PendingInitialFunding | null;
  createdAt: string;
  updatedAt: string;
};

export type StoredAuditEntry = AuditEntry & {
  ownerPubkey: string;
  seq: number;
  prevHash: string;
  hash: string;
};

export type AuthChallengeRecord = {
  challengeId: string;
  pubkey: string;
  message: string;
  expiresAt: number;
};

export type AuthSessionRecord = {
  tokenHash: string;
  ownerPubkey: string;
  expiresAt: number;
  createdAt: number;
};

/**
 * Runtime secrets bound via `wrangler secret put` or `.dev.vars` (never committed in `wrangler.jsonc`).
 */
export type WorkerSecrets = {
  SESSION_COOKIE_SECRET?: string;
  KEYSTORE_MASTER_KEY?: string;
  AUDIT_MASTER_KEY?: string;
  GROQ_API_KEY?: string;
  SOLANA_RPC_URL_SECRET?: string;
  ADMIN_PUBKEY?: string;
  ALLOWED_OWNERS?: string;
};
