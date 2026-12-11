import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import type { DatabaseSync as NodeDatabaseSync, SQLInputValue } from 'node:sqlite';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');

function toSqlValues(params: unknown[]): SQLInputValue[] {
  return params.map((value) => {
    if (value === undefined) return null;
    if (typeof value === 'boolean') return value ? 1 : 0;
    return value as SQLInputValue;
  });
}

function makeMeta(changes = 0, lastRowId = 0): D1Meta & Record<string, unknown> {
  return {
    duration: 0,
    size_after: 0,
    rows_read: 0,
    rows_written: changes,
    last_row_id: lastRowId,
    changed_db: changes > 0,
    changes,
  };
}

class SqlitePreparedStatement {
  constructor(
    private readonly sqlite: NodeDatabaseSync,
    private readonly sql: string,
    private readonly params: unknown[] = [],
  ) {}

  bind(...values: unknown[]): D1PreparedStatement {
    return new SqlitePreparedStatement(
      this.sqlite,
      this.sql,
      values,
    ) as unknown as D1PreparedStatement;
  }

  async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
    const stmt = this.sqlite.prepare(this.sql);
    const row = stmt.get(...toSqlValues(this.params)) as Record<string, unknown> | undefined;
    if (!row) return null;
    if (colName !== undefined) {
      return (row[colName] ?? null) as T | null;
    }
    return { ...row } as T;
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const stmt = this.sqlite.prepare(this.sql);
    const rows = stmt.all(...toSqlValues(this.params)) as Record<string, unknown>[];
    return {
      success: true,
      results: rows.map((r) => ({ ...r }) as T),
      meta: makeMeta(0, 0),
    };
  }

  runSync<T = Record<string, unknown>>(): D1Result<T> {
    const stmt = this.sqlite.prepare(this.sql);
    const res = stmt.run(...toSqlValues(this.params));
    return {
      success: true,
      results: [],
      meta: makeMeta(Number(res.changes), Number(res.lastInsertRowid)),
    };
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return this.runSync<T>();
  }

  async raw<T = unknown[]>(): Promise<T[]> {
    const stmt = this.sqlite.prepare(this.sql);
    const rows = stmt.all(...toSqlValues(this.params)) as Record<string, unknown>[];
    return rows.map((row) => Object.values(row) as T);
  }
}

export class SqliteD1Database {
  readonly sqlite: NodeDatabaseSync;

  constructor() {
    this.sqlite = new DatabaseSync(':memory:');
    this.sqlite.exec('PRAGMA foreign_keys = ON;');
  }

  prepare(query: string): D1PreparedStatement {
    return new SqlitePreparedStatement(this.sqlite, query) as unknown as D1PreparedStatement;
  }

  async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    const results: D1Result<T>[] = [];
    this.sqlite.exec('BEGIN');
    try {
      for (const stmt of statements) {
        results.push((stmt as unknown as SqlitePreparedStatement).runSync<T>());
      }
      this.sqlite.exec('COMMIT');
      return results;
    } catch (err) {
      this.sqlite.exec('ROLLBACK');
      throw err;
    }
  }

  async exec(query: string): Promise<D1ExecResult> {
    this.sqlite.exec(query);
    return { count: 1, duration: 0 };
  }

  async dump(): Promise<ArrayBuffer> {
    throw new Error('dump() is not implemented in SqliteD1Database');
  }

  applyMigrations(): void {
    const migrationsDir = resolve(import.meta.dirname, '../migrations');
    const files = readdirSync(migrationsDir)
      .filter((name) => name.endsWith('.sql'))
      .sort();
    for (const file of files) {
      const sql = readFileSync(resolve(migrationsDir, file), 'utf8');
      this.sqlite.exec(sql);
    }
  }

  asD1(): D1Database {
    return this as unknown as D1Database;
  }
}

export function createTestD1(): SqliteD1Database {
  const db = new SqliteD1Database();
  db.applyMigrations();
  return db;
}
