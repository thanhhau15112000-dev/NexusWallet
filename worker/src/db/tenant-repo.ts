import {
  defaultPolicy,
  PolicySchema,
  type Policy,
} from '@nexus/shared';
import {
  PendingInitialFundingSchema,
  SealedKeystoreSchema,
  type PendingInitialFunding,
  type SealedKeystore,
  type TenantRecord,
} from './types.js';

type TenantRow = {
  owner_pubkey: string;
  agent_id: string;
  agent_pubkey: string;
  keystore_version: number;
  keystore_salt: string;
  keystore_iv: string;
  keystore_tag: string;
  keystore_ciphertext: string;
  frozen_at: string | null;
  claimed_initial_funding: number;
  pending_initial_funding_json: string | null;
  created_at: string;
  updated_at: string;
};

type PolicyRow = {
  owner_pubkey: string;
  agent_id: string;
  version: number;
  policy_json: string;
  updated_at: string;
};

type McpTokenRow = {
  token_hash: string;
};

function mapTenantRow(row: TenantRow): TenantRecord {
  return {
    ownerPubkey: row.owner_pubkey,
    agentId: row.agent_id,
    agentPubkey: row.agent_pubkey,
    keystore: SealedKeystoreSchema.parse({
      version: row.keystore_version,
      salt: row.keystore_salt,
      iv: row.keystore_iv,
      tag: row.keystore_tag,
      ciphertext: row.keystore_ciphertext,
    }),
    frozenAt: row.frozen_at,
    claimedInitialFunding: row.claimed_initial_funding === 1,
    pendingInitialFunding: row.pending_initial_funding_json
      ? PendingInitialFundingSchema.parse(JSON.parse(row.pending_initial_funding_json))
      : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export type SystemKeystoreRecord = {
  keyName: string;
  publicKey: string;
  keystore: SealedKeystore;
  createdAt: string;
  updatedAt: string;
};

type SystemKeystoreRow = {
  key_name: string;
  public_key: string;
  version: number;
  salt: string;
  iv: string;
  tag: string;
  ciphertext: string;
  created_at: string;
  updated_at: string;
};

export type PolicyUpdateInput = Omit<
  Policy,
  'version' | 'updatedAt' | 'agentId' | 'maxSolLamportsPerDay'
> & {
  maxSolLamportsPerDay?: number | null;
};

export class TenantRepository {
  constructor(private readonly db: D1Database) {}

  async tenantExists(ownerPubkey: string): Promise<boolean> {
    const row = await this.db
      .prepare(`SELECT 1 AS found FROM tenants WHERE owner_pubkey = ? LIMIT 1`)
      .bind(ownerPubkey)
      .first<{ found: number }>();
    return Boolean(row);
  }

  async getTenant(ownerPubkey: string): Promise<TenantRecord | null> {
    const row = await this.db
      .prepare(
        `SELECT owner_pubkey, agent_id, agent_pubkey, keystore_version, keystore_salt,
                keystore_iv, keystore_tag, keystore_ciphertext, frozen_at,
                claimed_initial_funding, pending_initial_funding_json, created_at, updated_at
         FROM tenants
         WHERE owner_pubkey = ?`,
      )
      .bind(ownerPubkey)
      .first<TenantRow>();
    return row ? mapTenantRow(row) : null;
  }

  async createTenant(input: {
    ownerPubkey: string;
    agentId: string;
    agentPubkey: string;
    keystore: SealedKeystore;
    nowIso?: string;
    seedOwnerRecipient?: boolean;
  }): Promise<TenantRecord> {
    const now = input.nowIso ?? new Date().toISOString();
    const keystore = SealedKeystoreSchema.parse(input.keystore);
    const initialPolicy = defaultPolicy(input.agentId);
    if (input.seedOwnerRecipient !== false) {
      initialPolicy.allowedRecipients = [{ label: 'my-wallet', address: input.ownerPubkey }];
    }
    const parsedPolicy = PolicySchema.parse({
      ...initialPolicy,
      updatedAt: now,
    });

    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO tenants (
             owner_pubkey, agent_id, agent_pubkey, keystore_version, keystore_salt,
             keystore_iv, keystore_tag, keystore_ciphertext, frozen_at,
             claimed_initial_funding, pending_initial_funding_json, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, NULL, ?, ?)`,
        )
        .bind(
          input.ownerPubkey,
          input.agentId,
          input.agentPubkey,
          keystore.version,
          keystore.salt,
          keystore.iv,
          keystore.tag,
          keystore.ciphertext,
          now,
          now,
        ),
      this.db
        .prepare(
          `INSERT INTO policies (owner_pubkey, agent_id, version, policy_json, updated_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .bind(
          input.ownerPubkey,
          parsedPolicy.agentId,
          parsedPolicy.version,
          JSON.stringify(parsedPolicy),
          parsedPolicy.updatedAt,
        ),
    ]);

    return {
      ownerPubkey: input.ownerPubkey,
      agentId: input.agentId,
      agentPubkey: input.agentPubkey,
      keystore,
      frozenAt: null,
      claimedInitialFunding: false,
      pendingInitialFunding: null,
      createdAt: now,
      updatedAt: now,
    };
  }

  async ensureTenant(input: {
    ownerPubkey: string;
    agentId: string;
    createKeystore: () => Promise<{ agentPubkey: string; keystore: SealedKeystore }>;
    seedOwnerRecipient?: boolean;
  }): Promise<{ tenant: TenantRecord; created: boolean }> {
    const existing = await this.getTenant(input.ownerPubkey);
    if (existing) {
      return { tenant: existing, created: false };
    }

    const generated = await input.createKeystore();
    try {
      const tenant = await this.createTenant({
        ownerPubkey: input.ownerPubkey,
        agentId: input.agentId,
        agentPubkey: generated.agentPubkey,
        keystore: generated.keystore,
        seedOwnerRecipient: input.seedOwnerRecipient,
      });
      return { tenant, created: true };
    } catch (err) {
      const raced = await this.getTenant(input.ownerPubkey);
      if (raced) {
        return { tenant: raced, created: false };
      }
      throw err;
    }
  }

  async getSystemKeystore(keyName: string): Promise<SystemKeystoreRecord | null> {
    const row = await this.db
      .prepare(
        `SELECT key_name, public_key, version, salt, iv, tag, ciphertext, created_at, updated_at
         FROM system_keystores
         WHERE key_name = ?`,
      )
      .bind(keyName)
      .first<SystemKeystoreRow>();
    if (!row) return null;
    return {
      keyName: row.key_name,
      publicKey: row.public_key,
      keystore: SealedKeystoreSchema.parse({
        version: row.version,
        salt: row.salt,
        iv: row.iv,
        tag: row.tag,
        ciphertext: row.ciphertext,
      }),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  async ensureSystemKeystore(
    keyName: string,
    createFn: () => Promise<{ publicKey: string; keystore: SealedKeystore }>,
  ): Promise<SystemKeystoreRecord> {
    const existing = await this.getSystemKeystore(keyName);
    if (existing) return existing;

    const generated = await createFn();
    const keystore = SealedKeystoreSchema.parse(generated.keystore);
    const now = new Date().toISOString();
    await this.db
      .prepare(
        `INSERT OR IGNORE INTO system_keystores (
           key_name, public_key, version, salt, iv, tag, ciphertext, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        keyName,
        generated.publicKey,
        keystore.version,
        keystore.salt,
        keystore.iv,
        keystore.tag,
        keystore.ciphertext,
        now,
        now,
      )
      .run();

    const stored = await this.getSystemKeystore(keyName);
    if (!stored) {
      throw new Error(`Failed to persist system keystore '${keyName}'`);
    }
    return stored;
  }

  async setFrozen(
    ownerPubkey: string,
    frozen: boolean,
    at?: string,
  ): Promise<{ changed: boolean; frozen: { at: string } | null }> {
    const current = await this.getTenant(ownerPubkey);
    if (!current) {
      throw new Error(`Tenant '${ownerPubkey}' does not exist`);
    }

    if (frozen) {
      if (current.frozenAt) {
        return { changed: false, frozen: { at: current.frozenAt } };
      }
      const frozenAt = at ?? new Date().toISOString();
      await this.db
        .prepare(`UPDATE tenants SET frozen_at = ?, updated_at = ? WHERE owner_pubkey = ?`)
        .bind(frozenAt, frozenAt, ownerPubkey)
        .run();
      return { changed: true, frozen: { at: frozenAt } };
    }

    if (!current.frozenAt) {
      return { changed: false, frozen: null };
    }
    const now = new Date().toISOString();
    await this.db
      .prepare(`UPDATE tenants SET frozen_at = NULL, updated_at = ? WHERE owner_pubkey = ?`)
      .bind(now, ownerPubkey)
      .run();
    return { changed: true, frozen: null };
  }

  async setPendingInitialFunding(ownerPubkey: string, pending: PendingInitialFunding): Promise<void> {
    const parsed = PendingInitialFundingSchema.parse(pending);
    const now = new Date().toISOString();
    const res = await this.db
      .prepare(
        `UPDATE tenants
         SET pending_initial_funding_json = ?, updated_at = ?
         WHERE owner_pubkey = ? AND claimed_initial_funding = 0`,
      )
      .bind(JSON.stringify(parsed), now, ownerPubkey)
      .run();

    if ((res.meta.changes ?? 0) === 0) {
      const tenant = await this.getTenant(ownerPubkey);
      if (!tenant) {
        throw new Error(`Tenant '${ownerPubkey}' does not exist`);
      }
      if (tenant.claimedInitialFunding) {
        throw new Error('initial funding has already been claimed');
      }
    }
  }

  async clearPendingInitialFunding(ownerPubkey: string): Promise<void> {
    const now = new Date().toISOString();
    await this.db
      .prepare(
        `UPDATE tenants SET pending_initial_funding_json = NULL, updated_at = ? WHERE owner_pubkey = ?`,
      )
      .bind(now, ownerPubkey)
      .run();
  }

  async setClaimedInitialFunding(ownerPubkey: string, claimed: boolean): Promise<void> {
    const now = new Date().toISOString();
    await this.db
      .prepare(
        `UPDATE tenants
         SET claimed_initial_funding = ?,
             pending_initial_funding_json = CASE WHEN ? = 1 THEN NULL ELSE pending_initial_funding_json END,
             updated_at = ?
         WHERE owner_pubkey = ?`,
      )
      .bind(claimed ? 1 : 0, claimed ? 1 : 0, now, ownerPubkey)
      .run();
  }

  async getPolicy(ownerPubkey: string): Promise<Policy | null> {
    const row = await this.db
      .prepare(
        `SELECT owner_pubkey, agent_id, version, policy_json, updated_at
         FROM policies
         WHERE owner_pubkey = ?`,
      )
      .bind(ownerPubkey)
      .first<PolicyRow>();
    if (!row) return null;
    return PolicySchema.parse(JSON.parse(row.policy_json));
  }

  async upsertPolicy(
    ownerPubkey: string,
    agentId: string,
    next: PolicyUpdateInput,
  ): Promise<Policy> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const existing = await this.getPolicy(ownerPubkey);
      const now = new Date().toISOString();
      if (!existing) {
        const parsed = PolicySchema.parse({
          ...next,
          agentId,
          version: 1,
          updatedAt: now,
        });
        try {
          await this.db
            .prepare(
              `INSERT INTO policies (owner_pubkey, agent_id, version, policy_json, updated_at)
               VALUES (?, ?, ?, ?, ?)`,
            )
            .bind(ownerPubkey, agentId, parsed.version, JSON.stringify(parsed), parsed.updatedAt)
            .run();
          return parsed;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes('UNIQUE') || msg.includes('PRIMARY KEY')) continue;
          throw err;
        }
      }

      const parsed = PolicySchema.parse({
        ...next,
        agentId,
        version: existing.version + 1,
        updatedAt: now,
      });
      const res = await this.db
        .prepare(
          `UPDATE policies
           SET agent_id = ?, version = ?, policy_json = ?, updated_at = ?
           WHERE owner_pubkey = ? AND version = ?`,
        )
        .bind(
          agentId,
          parsed.version,
          JSON.stringify(parsed),
          parsed.updatedAt,
          ownerPubkey,
          existing.version,
        )
        .run();
      if ((res.meta.changes ?? 0) > 0) {
        return parsed;
      }
    }

    throw new Error(`Concurrent policy update conflict for owner '${ownerPubkey}'`);
  }

  async getMcpTokenHash(ownerPubkey: string): Promise<string | null> {
    const row = await this.db
      .prepare(`SELECT token_hash FROM mcp_tokens WHERE owner_pubkey = ?`)
      .bind(ownerPubkey)
      .first<McpTokenRow>();
    return row ? row.token_hash : null;
  }

  async setMcpTokenHash(ownerPubkey: string, tokenHash: string): Promise<void> {
    const now = new Date().toISOString();
    await this.db
      .prepare(
        `INSERT INTO mcp_tokens (owner_pubkey, token_hash, created_at, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(owner_pubkey) DO UPDATE SET
           token_hash = excluded.token_hash,
           updated_at = excluded.updated_at`,
      )
      .bind(ownerPubkey, tokenHash, now, now)
      .run();
  }

  async deleteMcpToken(ownerPubkey: string): Promise<void> {
    await this.db
      .prepare(`DELETE FROM mcp_tokens WHERE owner_pubkey = ?`)
      .bind(ownerPubkey)
      .run();
  }
}
