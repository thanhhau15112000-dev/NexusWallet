type CountRow = { count: number };
type GrantIdRow = { grant_id: number };
type OldestRow = { oldest: number | null };

export type ReserveSeedResult =
  | { ok: true; grantId: number }
  | { ok: false; retryAfterSeconds: number };

export class SeedRepository {
  constructor(private readonly db: D1Database) {}

  async countInWindow(cutoffMs: number): Promise<number> {
    const row = await this.db
      .prepare(`SELECT COUNT(*) AS count FROM seed_grants WHERE granted_at > ?`)
      .bind(cutoffMs)
      .first<CountRow>();
    return Number(row?.count ?? 0);
  }

  async reserve(
    ownerPubkey: string,
    nowMs: number,
    cap: number,
    windowMs: number,
  ): Promise<ReserveSeedResult> {
    if (cap <= 0) {
      return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil(windowMs / 1000)) };
    }

    const cutoffMs = nowMs - windowMs;
    const inserted = await this.db
      .prepare(
        `INSERT INTO seed_grants (owner_pubkey, granted_at)
         SELECT ?, ?
         WHERE (SELECT COUNT(*) FROM seed_grants WHERE granted_at > ?) < ?
         RETURNING grant_id`,
      )
      .bind(ownerPubkey, nowMs, cutoffMs, cap)
      .first<GrantIdRow>();

    if (inserted) {
      return { ok: true, grantId: inserted.grant_id };
    }

    const oldestRow = await this.db
      .prepare(`SELECT MIN(granted_at) AS oldest FROM seed_grants WHERE granted_at > ?`)
      .bind(cutoffMs)
      .first<OldestRow>();

    const oldest = oldestRow?.oldest ?? null;
    const retryAfterSeconds =
      oldest === null ? 1 : Math.max(1, Math.ceil((oldest + windowMs - nowMs) / 1000));

    return { ok: false, retryAfterSeconds };
  }

  async release(grantId: number): Promise<void> {
    await this.db.prepare(`DELETE FROM seed_grants WHERE grant_id = ?`).bind(grantId).run();
  }

  async pruneExpired(cutoffMs: number): Promise<number> {
    const res = await this.db
      .prepare(`DELETE FROM seed_grants WHERE granted_at <= ?`)
      .bind(cutoffMs)
      .run();
    return res.meta.changes ?? 0;
  }
}
