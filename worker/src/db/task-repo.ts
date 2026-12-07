import {
  TaskCapabilityRecordSchema,
  TaskPaymentRecordSchema,
  TaskReceiptRecordSchema,
  type TaskCapabilityRecord,
  type TaskPaymentRecord,
  type TaskReceiptRecord,
} from '@nexus/shared';

type PayloadRow = {
  payload_json: string;
};

type TaskExpireRow = {
  owner_pubkey: string;
  task_id: string;
  payload_json: string;
};

export type UpsertOptions = {
  allowOverwrite?: boolean;
};

export class TaskRepository {
  constructor(private readonly db: D1Database) {}

  async getTasks(ownerPubkey: string): Promise<TaskCapabilityRecord[]> {
    const { results } = await this.db
      .prepare(
        `SELECT payload_json
         FROM task_capabilities
         WHERE owner_pubkey = ?
         ORDER BY created_at DESC`,
      )
      .bind(ownerPubkey)
      .all<PayloadRow>();
    return results.map((row) => TaskCapabilityRecordSchema.parse(JSON.parse(row.payload_json)));
  }

  async getTask(ownerPubkey: string, taskId: string): Promise<TaskCapabilityRecord | null> {
    const row = await this.db
      .prepare(
        `SELECT payload_json FROM task_capabilities WHERE owner_pubkey = ? AND task_id = ?`,
      )
      .bind(ownerPubkey, taskId)
      .first<PayloadRow>();
    return row ? TaskCapabilityRecordSchema.parse(JSON.parse(row.payload_json)) : null;
  }

  async upsertTask(
    ownerPubkey: string,
    task: TaskCapabilityRecord,
    options?: UpsertOptions,
  ): Promise<TaskCapabilityRecord> {
    const parsed = TaskCapabilityRecordSchema.parse(task);
    const now = new Date().toISOString();

    if (!options?.allowOverwrite) {
      const existing = await this.getTask(ownerPubkey, parsed.taskId);
      if (existing) {
        throw new Error(`Task with id '${parsed.taskId}' already exists`);
      }
    }

    await this.db
      .prepare(
        `INSERT INTO task_capabilities (
           owner_pubkey, task_id, agent_signer, status,
           budget_lamports, spent_lamports, per_payment_cap_lamports,
           expiry, payload_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(owner_pubkey, task_id) DO UPDATE SET
           agent_signer = excluded.agent_signer,
           status = excluded.status,
           budget_lamports = excluded.budget_lamports,
           spent_lamports = excluded.spent_lamports,
           per_payment_cap_lamports = excluded.per_payment_cap_lamports,
           expiry = excluded.expiry,
           payload_json = excluded.payload_json,
           updated_at = excluded.updated_at`,
      )
      .bind(
        ownerPubkey,
        parsed.taskId,
        parsed.agentSigner,
        parsed.status,
        parsed.budgetLamports,
        parsed.spentLamports,
        parsed.perPaymentCapLamports,
        parsed.expiry,
        JSON.stringify(parsed),
        now,
        now,
      )
      .run();

    return parsed;
  }

  async getPayments(ownerPubkey: string, taskId?: string): Promise<TaskPaymentRecord[]> {
    const sql = taskId
      ? `SELECT payload_json FROM task_payments WHERE owner_pubkey = ? AND task_id = ? ORDER BY created_at DESC`
      : `SELECT payload_json FROM task_payments WHERE owner_pubkey = ? ORDER BY created_at DESC`;
    const stmt = taskId
      ? this.db.prepare(sql).bind(ownerPubkey, taskId)
      : this.db.prepare(sql).bind(ownerPubkey);
    const { results } = await stmt.all<PayloadRow>();
    return results.map((row) => TaskPaymentRecordSchema.parse(JSON.parse(row.payload_json)));
  }

  async getPayment(
    ownerPubkey: string,
    taskId: string,
    paymentId: string,
  ): Promise<TaskPaymentRecord | null> {
    const row = await this.db
      .prepare(
        `SELECT payload_json
         FROM task_payments
         WHERE owner_pubkey = ? AND task_id = ? AND payment_id = ?`,
      )
      .bind(ownerPubkey, taskId, paymentId)
      .first<PayloadRow>();
    return row ? TaskPaymentRecordSchema.parse(JSON.parse(row.payload_json)) : null;
  }

  async upsertPayment(
    ownerPubkey: string,
    payment: TaskPaymentRecord,
    options?: UpsertOptions,
  ): Promise<TaskPaymentRecord> {
    const parsed = TaskPaymentRecordSchema.parse(payment);
    const now = new Date().toISOString();
    const createdAt = parsed.createdAt ?? now;

    if (!options?.allowOverwrite) {
      const existing = await this.getPayment(ownerPubkey, parsed.taskId, parsed.paymentId);
      if (existing) {
        throw new Error(`Payment with id '${parsed.paymentId}' already exists`);
      }
    }

    await this.db
      .prepare(
        `INSERT INTO task_payments (
           owner_pubkey, task_id, payment_id, worker, service_id,
           amount_lamports, status, payload_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(owner_pubkey, task_id, payment_id) DO UPDATE SET
           worker = excluded.worker,
           service_id = excluded.service_id,
           amount_lamports = excluded.amount_lamports,
           status = excluded.status,
           payload_json = excluded.payload_json,
           updated_at = excluded.updated_at`,
      )
      .bind(
        ownerPubkey,
        parsed.taskId,
        parsed.paymentId,
        parsed.worker,
        parsed.serviceId,
        parsed.amountLamports,
        parsed.status,
        JSON.stringify(parsed),
        createdAt,
        now,
      )
      .run();

    return parsed;
  }

  async getReceipts(ownerPubkey: string, taskId?: string): Promise<TaskReceiptRecord[]> {
    const sql = taskId
      ? `SELECT payload_json FROM task_receipts WHERE owner_pubkey = ? AND task_id = ? ORDER BY settled_at DESC`
      : `SELECT payload_json FROM task_receipts WHERE owner_pubkey = ? ORDER BY settled_at DESC`;
    const stmt = taskId
      ? this.db.prepare(sql).bind(ownerPubkey, taskId)
      : this.db.prepare(sql).bind(ownerPubkey);
    const { results } = await stmt.all<PayloadRow>();
    return results.map((row) => TaskReceiptRecordSchema.parse(JSON.parse(row.payload_json)));
  }

  async getReceipt(
    ownerPubkey: string,
    taskId: string,
    paymentId: string,
  ): Promise<TaskReceiptRecord | null> {
    const row = await this.db
      .prepare(
        `SELECT payload_json
         FROM task_receipts
         WHERE owner_pubkey = ? AND task_id = ? AND payment_id = ?`,
      )
      .bind(ownerPubkey, taskId, paymentId)
      .first<PayloadRow>();
    return row ? TaskReceiptRecordSchema.parse(JSON.parse(row.payload_json)) : null;
  }

  async upsertReceipt(
    ownerPubkey: string,
    receipt: TaskReceiptRecord,
    options?: UpsertOptions,
  ): Promise<TaskReceiptRecord> {
    const parsed = TaskReceiptRecordSchema.parse(receipt);
    const now = new Date().toISOString();

    if (!options?.allowOverwrite) {
      const existing = await this.getReceipt(ownerPubkey, parsed.taskId, parsed.paymentId);
      if (existing) {
        throw new Error(`Receipt for payment '${parsed.paymentId}' already exists`);
      }
    }

    await this.db
      .prepare(
        `INSERT INTO task_receipts (
           owner_pubkey, task_id, payment_id, worker, service_id,
           amount_lamports, settled_at, payload_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(owner_pubkey, task_id, payment_id) DO UPDATE SET
           worker = excluded.worker,
           service_id = excluded.service_id,
           amount_lamports = excluded.amount_lamports,
           settled_at = excluded.settled_at,
           payload_json = excluded.payload_json`,
      )
      .bind(
        ownerPubkey,
        parsed.taskId,
        parsed.paymentId,
        parsed.worker,
        parsed.serviceId,
        parsed.amountLamports,
        parsed.settledAt,
        JSON.stringify(parsed),
        now,
      )
      .run();

    return parsed;
  }

  async expireOverdueTasks(nowSeconds: number): Promise<number> {
    const { results } = await this.db
      .prepare(
        `SELECT owner_pubkey, task_id, payload_json
         FROM task_capabilities
         WHERE status = 'active' AND expiry <= ?`,
      )
      .bind(nowSeconds)
      .all<TaskExpireRow>();

    if (results.length === 0) return 0;

    const nowIso = new Date().toISOString();
    const statements = results.map((row) => {
      const parsed = TaskCapabilityRecordSchema.parse(JSON.parse(row.payload_json));
      const updated: TaskCapabilityRecord = {
        ...parsed,
        status: 'expired',
      };
      return this.db
        .prepare(
          `UPDATE task_capabilities
           SET status = 'expired', payload_json = ?, updated_at = ?
           WHERE owner_pubkey = ? AND task_id = ? AND status = 'active'`,
        )
        .bind(JSON.stringify(updated), nowIso, row.owner_pubkey, row.task_id);
    });

    const batchResults = await this.db.batch(statements);
    return batchResults.reduce((total, res) => total + (res.meta.changes ?? 0), 0);
  }
}
