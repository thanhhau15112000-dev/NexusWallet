import type { AuthChallengeRecord, AuthSessionRecord } from './types.js';

type ChallengeRow = {
  challenge_id: string;
  pubkey: string;
  message: string;
  expires_at: number;
};

type SessionRow = {
  token_hash: string;
  owner_pubkey: string;
  expires_at: number;
  created_at: number;
};

export class SessionRepository {
  constructor(private readonly db: D1Database) {}

  async createChallenge(record: AuthChallengeRecord): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO auth_challenges (challenge_id, pubkey, message, expires_at)
         VALUES (?, ?, ?, ?)`,
      )
      .bind(record.challengeId, record.pubkey, record.message, record.expiresAt)
      .run();
  }

  /** Atomically consumes a challenge so it cannot be replayed across concurrent isolates. */
  async consumeChallenge(challengeId: string, nowMs: number): Promise<AuthChallengeRecord | null> {
    const row = await this.db
      .prepare(
        `DELETE FROM auth_challenges
         WHERE challenge_id = ?
         RETURNING challenge_id, pubkey, message, expires_at`,
      )
      .bind(challengeId)
      .first<ChallengeRow>();

    if (!row || row.expires_at <= nowMs) {
      return null;
    }
    return {
      challengeId: row.challenge_id,
      pubkey: row.pubkey,
      message: row.message,
      expiresAt: row.expires_at,
    };
  }

  async createSession(record: AuthSessionRecord): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO auth_sessions (token_hash, owner_pubkey, expires_at, created_at)
         VALUES (?, ?, ?, ?)`,
      )
      .bind(record.tokenHash, record.ownerPubkey, record.expiresAt, record.createdAt)
      .run();
  }

  async getSession(tokenHash: string, nowMs: number): Promise<AuthSessionRecord | null> {
    const row = await this.db
      .prepare(
        `SELECT token_hash, owner_pubkey, expires_at, created_at
         FROM auth_sessions
         WHERE token_hash = ?`,
      )
      .bind(tokenHash)
      .first<SessionRow>();

    if (!row || row.expires_at <= nowMs) {
      return null;
    }
    return {
      tokenHash: row.token_hash,
      ownerPubkey: row.owner_pubkey,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
    };
  }

  async revokeSession(tokenHash: string): Promise<boolean> {
    const res = await this.db
      .prepare(`DELETE FROM auth_sessions WHERE token_hash = ?`)
      .bind(tokenHash)
      .run();
    return (res.meta.changes ?? 0) > 0;
  }

  async pruneExpired(
    nowMs: number,
  ): Promise<{ challengesDeleted: number; sessionsDeleted: number }> {
    const [challengesRes, sessionsRes] = await this.db.batch([
      this.db.prepare(`DELETE FROM auth_challenges WHERE expires_at <= ?`).bind(nowMs),
      this.db.prepare(`DELETE FROM auth_sessions WHERE expires_at <= ?`).bind(nowMs),
    ]);

    return {
      challengesDeleted: challengesRes?.meta.changes ?? 0,
      sessionsDeleted: sessionsRes?.meta.changes ?? 0,
    };
  }
}
