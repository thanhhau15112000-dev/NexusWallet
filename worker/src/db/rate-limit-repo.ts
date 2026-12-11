type RateLimitRow = {
  count: number;
  reset_at: number;
};

export class RateLimitRepository {
  constructor(private readonly db: D1Database) {}

  /**
   * Atomically advances a fixed-window counter in D1 and returns whether the
   * request is within `limit`. Clamps stored count at `limit + 1`.
   */
  async hit(
    key: string,
    limit: number,
    windowMs: number,
    nowMs: number = Date.now(),
  ): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
    const nextResetAt = nowMs + windowMs;
    const row = await this.db
      .prepare(
        `INSERT INTO rate_limits (bucket_key, count, reset_at)
         VALUES (?, 1, ?)
         ON CONFLICT(bucket_key) DO UPDATE SET
           count = CASE
             WHEN rate_limits.reset_at <= ? THEN 1
             WHEN rate_limits.count <= ? THEN rate_limits.count + 1
             ELSE rate_limits.count
           END,
           reset_at = CASE
             WHEN rate_limits.reset_at <= ? THEN ?
             ELSE rate_limits.reset_at
           END
         RETURNING count, reset_at`,
      )
      .bind(key, nextResetAt, nowMs, limit, nowMs, nextResetAt)
      .first<RateLimitRow>();

    if (!row) {
      throw new Error(`Failed to update rate limit bucket '${key}'`);
    }

    if (row.count > limit) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((row.reset_at - nowMs) / 1000)),
      };
    }

    return { allowed: true, retryAfterSeconds: 0 };
  }

  async pruneExpired(nowMs: number): Promise<number> {
    const res = await this.db
      .prepare(`DELETE FROM rate_limits WHERE reset_at <= ?`)
      .bind(nowMs)
      .run();
    return res.meta.changes ?? 0;
  }
}
