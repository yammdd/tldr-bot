import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

const SCHEMA_PATH = path.resolve(process.cwd(), "migrations/0001_init.sql");

class MockD1PreparedStatement {
  private readonly db: DatabaseSync;
  private readonly sql: string;
  private readonly bound: SQLInputValue[];

  constructor(db: DatabaseSync, sql: string, bound: SQLInputValue[] = []) {
    this.db = db;
    this.sql = sql;
    this.bound = bound;
  }

  bind(...values: unknown[]): MockD1PreparedStatement {
    const normalized = values.map((v) =>
      v === undefined ? null : (v as SQLInputValue)
    );
    return new MockD1PreparedStatement(this.db, this.sql, normalized);
  }

  async first<T = Record<string, unknown>>(): Promise<T | null> {
    const stmt = this.db.prepare(this.sql);
    const row = stmt.get(...this.bound);
    return row ? ({ ...row } as T) : null;
  }

  async all<T = Record<string, unknown>>(): Promise<{
    results: T[];
    success: true;
  }> {
    const stmt = this.db.prepare(this.sql);
    const rows = stmt.all(...this.bound).map((r) => ({ ...r }) as T);
    return { results: rows, success: true };
  }

  async run(): Promise<{
    success: true;
    meta: { changes: number; last_row_id: number };
  }> {
    const stmt = this.db.prepare(this.sql);
    const res = stmt.run(...this.bound);
    return {
      success: true,
      meta: {
        changes: Number(res.changes),
        last_row_id: Number(res.lastInsertRowid),
      },
    };
  }
}

export function createMockD1(): D1Database {
  const sqlite = new DatabaseSync(":memory:");
  const schemaSql = fs.readFileSync(SCHEMA_PATH, "utf8");
  sqlite.exec(schemaSql);

  const mock = {
    prepare(sql: string) {
      return new MockD1PreparedStatement(sqlite, sql);
    },
    async batch(statements: MockD1PreparedStatement[]) {
      const results = [];
      sqlite.exec("BEGIN");
      try {
        for (const stmt of statements) {
          results.push(await stmt.run());
        }
        sqlite.exec("COMMIT");
      } catch (err) {
        sqlite.exec("ROLLBACK");
        throw err;
      }
      return results;
    },
    async exec(sql: string) {
      sqlite.exec(sql);
      return { count: 1, duration: 0 };
    },
  };

  return mock as unknown as D1Database;
}
