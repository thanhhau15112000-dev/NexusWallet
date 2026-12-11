import { mayHaveMovedFunds, type PaymentRequest } from '@nexus/shared';

type PaymentRequestRow = {
  id: string;
  owner_pubkey: string;
  payload_json: string;
};

type PruneCandidateRow = {
  id: string;
  status: string;
  may_have_moved_funds: number;
  created_at: string;
};

export type StaleInFlightRequest = {
  ownerPubkey: string;
  requestId: string;
  txSignature: string;
};

type StaleInFlightRow = {
  owner_pubkey: string;
  id: string;
  tx_signature: string;
};

const IN_FLIGHT_STATUSES = new Set(['planned', 'pending_approval', 'approved', 'auto_approved']);

function isLoadBearingRow(row: PruneCandidateRow, cutoffIso: string): boolean {
  if (IN_FLIGHT_STATUSES.has(row.status)) return true;
  return row.may_have_moved_funds === 1 && row.created_at >= cutoffIso;
}

export class RequestRepository {
  constructor(private readonly db: D1Database) {}

  async getRequest(ownerPubkey: string, id: string): Promise<PaymentRequest | null> {
    const row = await this.db
      .prepare(`SELECT payload_json FROM payment_requests WHERE owner_pubkey = ? AND id = ?`)
      .bind(ownerPubkey, id)
      .first<{ payload_json: string }>();
    return row ? (JSON.parse(row.payload_json) as PaymentRequest) : null;
  }

  async findByIdempotencyKey(ownerPubkey: string, key: string): Promise<PaymentRequest | null> {
    const row = await this.db
      .prepare(
        `SELECT payload_json FROM payment_requests WHERE owner_pubkey = ? AND idempotency_key = ?`,
      )
      .bind(ownerPubkey, key)
      .first<{ payload_json: string }>();
    return row ? (JSON.parse(row.payload_json) as PaymentRequest) : null;
  }

  async listRequests(ownerPubkey: string, limit = 200): Promise<PaymentRequest[]> {
    const { results } = await this.db
      .prepare(
        `SELECT payload_json
         FROM payment_requests
         WHERE owner_pubkey = ?
         ORDER BY created_at DESC
         LIMIT ?`,
      )
      .bind(ownerPubkey, limit)
      .all<{ payload_json: string }>();
    return results.map((row) => JSON.parse(row.payload_json) as PaymentRequest);
  }

  async putRequest(ownerPubkey: string, request: PaymentRequest): Promise<PaymentRequest> {
    const next: PaymentRequest = {
      ...request,
      updatedAt: new Date().toISOString(),
    };
    const approvalExpiresAt =
      next.status === 'pending_approval' ? (next.approval?.payload.expiresAt ?? null) : null;
    const txSignature = next.execution?.signature ?? null;
    const movedFunds = mayHaveMovedFunds(next) ? 1 : 0;

    const res = await this.db
      .prepare(
        `INSERT INTO payment_requests (
           id, owner_pubkey, agent_id, status, idempotency_key,
           approval_expires_at, tx_signature, may_have_moved_funds,
           payload_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           agent_id = excluded.agent_id,
           status = excluded.status,
           idempotency_key = excluded.idempotency_key,
           approval_expires_at = excluded.approval_expires_at,
           tx_signature = excluded.tx_signature,
           may_have_moved_funds = excluded.may_have_moved_funds,
           payload_json = excluded.payload_json,
           updated_at = excluded.updated_at
         WHERE payment_requests.owner_pubkey = excluded.owner_pubkey`,
      )
      .bind(
        next.id,
        ownerPubkey,
        next.agentId,
        next.status,
        next.idempotencyKey ?? null,
        approvalExpiresAt,
        txSignature,
        movedFunds,
        JSON.stringify(next),
        next.createdAt,
        next.updatedAt,
      )
      .run();

    if ((res.meta.changes ?? 0) === 0) {
      throw new Error(`Payment request '${next.id}' belongs to a different owner`);
    }

    return next;
  }

  async tryMarkApproved(
    ownerPubkey: string,
    requestId: string,
    updated: PaymentRequest,
  ): Promise<boolean> {
    const res = await this.db
      .prepare(
        `UPDATE payment_requests
         SET status = 'approved',
             approval_expires_at = NULL,
             payload_json = ?,
             updated_at = ?
         WHERE id = ? AND owner_pubkey = ? AND status = 'pending_approval'`,
      )
      .bind(JSON.stringify(updated), updated.updatedAt, requestId, ownerPubkey)
      .run();
    return (res.meta.changes ?? 0) > 0;
  }

  async listPendingApprovals(ownerPubkey: string): Promise<PaymentRequest[]> {
    const { results } = await this.db
      .prepare(
        `SELECT payload_json
         FROM payment_requests
         WHERE owner_pubkey = ? AND status = 'pending_approval'
         ORDER BY created_at DESC`,
      )
      .bind(ownerPubkey)
      .all<{ payload_json: string }>();
    return results.map((row) => JSON.parse(row.payload_json) as PaymentRequest);
  }

  async expirePendingApprovals(nowIso: string): Promise<number> {
    const { results } = await this.db
      .prepare(
        `SELECT id, owner_pubkey, payload_json
         FROM payment_requests
         WHERE status = 'pending_approval'
           AND approval_expires_at IS NOT NULL
           AND approval_expires_at <= ?`,
      )
      .bind(nowIso)
      .all<PaymentRequestRow>();

    if (results.length === 0) return 0;

    const statements = results.map((row) => {
      const parsed = JSON.parse(row.payload_json) as PaymentRequest;
      const updated: PaymentRequest = {
        ...parsed,
        status: 'expired',
        updatedAt: nowIso,
      };
      return this.db
        .prepare(
          `UPDATE payment_requests
           SET status = 'expired', approval_expires_at = NULL, payload_json = ?, updated_at = ?
           WHERE id = ? AND owner_pubkey = ? AND status = 'pending_approval'`,
        )
        .bind(JSON.stringify(updated), nowIso, row.id, row.owner_pubkey);
    });

    const batchResults = await this.db.batch(statements);
    return batchResults.reduce((total, res) => total + (res.meta.changes ?? 0), 0);
  }

  async listStaleInFlightWithSignature(
    olderThanIso: string,
    limit = 50,
  ): Promise<StaleInFlightRequest[]> {
    const { results } = await this.db
      .prepare(
        `SELECT owner_pubkey, id, tx_signature
         FROM payment_requests
         WHERE status IN ('approved', 'auto_approved')
           AND tx_signature IS NOT NULL
           AND updated_at <= ?
         ORDER BY updated_at ASC
         LIMIT ?`,
      )
      .bind(olderThanIso, limit)
      .all<StaleInFlightRow>();

    return results.map((row) => ({
      ownerPubkey: row.owner_pubkey,
      requestId: row.id,
      txSignature: row.tx_signature,
    }));
  }

  /**
   * Keeps the request list near `maxRequests`, oldest first, but never drops a request
   * that is in-flight or may have moved funds inside the 24h cutoff window.
   */
  async pruneOldRequests(
    ownerPubkey: string,
    maxRequests: number,
    cutoffIso: string,
  ): Promise<number> {
    const { results } = await this.db
      .prepare(
        `SELECT id, status, may_have_moved_funds, created_at
         FROM payment_requests
         WHERE owner_pubkey = ?
         ORDER BY created_at ASC`,
      )
      .bind(ownerPubkey)
      .all<PruneCandidateRow>();

    let excess = results.length - maxRequests;
    if (excess <= 0) return 0;

    const toDelete: string[] = [];
    for (const row of results) {
      if (excess <= 0) break;
      if (!isLoadBearingRow(row, cutoffIso)) {
        toDelete.push(row.id);
        excess -= 1;
      }
    }

    if (toDelete.length === 0) return 0;

    const statements = toDelete.map((id) =>
      this.db
        .prepare(`DELETE FROM payment_requests WHERE id = ? AND owner_pubkey = ?`)
        .bind(id, ownerPubkey),
    );
    const batchResults = await this.db.batch(statements);
    return batchResults.reduce((total, res) => total + (res.meta.changes ?? 0), 0);
  }
}
