import type { AuditEntry } from '@nexus/shared';
import type { StoredAuditEntry } from './types.js';

export const GENESIS_PREV_HASH =
  '0000000000000000000000000000000000000000000000000000000000000000';

type AuditRow = {
  owner_pubkey: string;
  seq: number;
  id: string;
  at: string;
  request_id: string | null;
  event: string;
  sealed_iv: string;
  sealed_tag: string;
  sealed_ciphertext: string;
  prev_hash: string;
  hash: string;
};

type LatestAuditRow = {
  seq: number;
  hash: string;
};

const encoder = new TextEncoder();

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(input));
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, '0');
  }
  return hex;
}

function canonicalAuditPayload(entry: {
  prevHash: string;
  id: string;
  at: string;
  requestId: string | null;
  event: string;
  sealed: AuditEntry['sealed'];
}): string {
  return `${entry.prevHash}:${entry.id}:${entry.at}:${entry.requestId ?? ''}:${entry.event}:${entry.sealed.ciphertext}:${entry.sealed.tag}`;
}

function mapAuditRow(row: AuditRow): StoredAuditEntry {
  return {
    ownerPubkey: row.owner_pubkey,
    seq: row.seq,
    id: row.id,
    at: row.at,
    requestId: row.request_id,
    event: row.event,
    sealed: {
      iv: row.sealed_iv,
      tag: row.sealed_tag,
      ciphertext: row.sealed_ciphertext,
    },
    prevHash: row.prev_hash,
    hash: row.hash,
  };
}

export class AuditRepository {
  constructor(private readonly db: D1Database) {}

  async append(
    ownerPubkey: string,
    input: {
      id?: string;
      at?: string;
      requestId: string | null;
      event: string;
      sealed: AuditEntry['sealed'];
    },
  ): Promise<StoredAuditEntry> {
    const id = input.id ?? crypto.randomUUID();
    const at = input.at ?? new Date().toISOString();

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const latest = await this.db
        .prepare(
          `SELECT seq, hash
           FROM audit_logs
           WHERE owner_pubkey = ?
           ORDER BY seq DESC
           LIMIT 1`,
        )
        .bind(ownerPubkey)
        .first<LatestAuditRow>();

      const nextSeq = (latest?.seq ?? 0) + 1;
      const prevHash = latest?.hash ?? GENESIS_PREV_HASH;
      const hash = await sha256Hex(
        canonicalAuditPayload({
          prevHash,
          id,
          at,
          requestId: input.requestId,
          event: input.event,
          sealed: input.sealed,
        }),
      );

      try {
        await this.db
          .prepare(
            `INSERT INTO audit_logs (
               owner_pubkey, seq, id, at, request_id, event,
               sealed_iv, sealed_tag, sealed_ciphertext, prev_hash, hash
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            ownerPubkey,
            nextSeq,
            id,
            at,
            input.requestId,
            input.event,
            input.sealed.iv,
            input.sealed.tag,
            input.sealed.ciphertext,
            prevHash,
            hash,
          )
          .run();

        return {
          ownerPubkey,
          seq: nextSeq,
          id,
          at,
          requestId: input.requestId,
          event: input.event,
          sealed: input.sealed,
          prevHash,
          hash,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes('UNIQUE') && attempt < 2) {
          continue;
        }
        throw err;
      }
    }

    throw new Error(`Failed to append audit entry for owner '${ownerPubkey}' due to contention`);
  }

  async list(ownerPubkey: string, limit = 100): Promise<StoredAuditEntry[]> {
    const { results } = await this.db
      .prepare(
        `SELECT owner_pubkey, seq, id, at, request_id, event,
                sealed_iv, sealed_tag, sealed_ciphertext, prev_hash, hash
         FROM audit_logs
         WHERE owner_pubkey = ?
         ORDER BY seq DESC
         LIMIT ?`,
      )
      .bind(ownerPubkey, limit)
      .all<AuditRow>();
    return results.map(mapAuditRow);
  }

  async verifyIntegrity(
    ownerPubkey: string,
  ): Promise<{ valid: boolean; compromisedSeq?: number; reason?: string; checkedCount: number }> {
    const { results } = await this.db
      .prepare(
        `SELECT owner_pubkey, seq, id, at, request_id, event,
                sealed_iv, sealed_tag, sealed_ciphertext, prev_hash, hash
         FROM audit_logs
         WHERE owner_pubkey = ?
         ORDER BY seq ASC`,
      )
      .bind(ownerPubkey)
      .all<AuditRow>();

    let expectedPrevHash = GENESIS_PREV_HASH;
    let expectedSeq = 1;

    for (const row of results) {
      if (row.seq !== expectedSeq) {
        return {
          valid: false,
          compromisedSeq: row.seq,
          reason: 'sequence_gap',
          checkedCount: expectedSeq - 1,
        };
      }
      if (!row.hash || !row.prev_hash) {
        return {
          valid: false,
          compromisedSeq: row.seq,
          reason: 'missing_hash_metadata',
          checkedCount: expectedSeq - 1,
        };
      }
      if (row.prev_hash !== expectedPrevHash) {
        return {
          valid: false,
          compromisedSeq: row.seq,
          reason: 'broken_hash_chain',
          checkedCount: expectedSeq - 1,
        };
      }

      const calculated = await sha256Hex(
        canonicalAuditPayload({
          prevHash: row.prev_hash,
          id: row.id,
          at: row.at,
          requestId: row.request_id,
          event: row.event,
          sealed: {
            iv: row.sealed_iv,
            tag: row.sealed_tag,
            ciphertext: row.sealed_ciphertext,
          },
        }),
      );

      if (row.hash !== calculated) {
        return {
          valid: false,
          compromisedSeq: row.seq,
          reason: 'tampered_entry_hash',
          checkedCount: expectedSeq - 1,
        };
      }

      expectedPrevHash = row.hash;
      expectedSeq += 1;
    }

    return { valid: true, checkedCount: results.length };
  }
}
