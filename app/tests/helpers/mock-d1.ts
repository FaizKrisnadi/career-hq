import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

const migrationsDir = fileURLToPath(new URL("../../migrations", import.meta.url));
const MIGRATION_FILES = [
  "0001_init.sql",
  "0002_company_key.sql",
  "0003_fit_nullable_opp.sql",
  "0004_sessions.sql",
];

interface BoundStatement {
  sql: string;
  params: SQLInputValue[];
  bind(...values: unknown[]): BoundStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[]; success: boolean; meta: Record<string, unknown> }>;
  run(): Promise<{ results: unknown[]; success: boolean; meta: Record<string, unknown> }>;
}

export interface MockD1 {
  sqlite: DatabaseSync;
  d1: D1Database;
  batchCalls: number;
  close(): void;
}

function toSqlValue(v: unknown): SQLInputValue {
  if (v === undefined || v === null) return null;
  if (typeof v === "string" || typeof v === "number" || typeof v === "bigint") return v;
  if (v instanceof Uint8Array) return v;
  if (typeof v === "boolean") return v ? 1 : 0;
  return String(v);
}

export function createMockD1(): MockD1 {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON;");
  for (const file of MIGRATION_FILES) {
    sqlite.exec(readFileSync(join(migrationsDir, file), "utf8"));
  }

  let batchCalls = 0;

  function execStatement(sql: string, params: SQLInputValue[]) {
    const stmt = sqlite.prepare(sql);
    const returnsRows = /^\s*SELECT\b|\bRETURNING\b/i.test(sql);
    if (returnsRows) {
      const rows = stmt.all(...params) as Record<string, unknown>[];
      return { results: rows, success: true, meta: {} };
    }
    stmt.run(...params);
    return { results: [], success: true, meta: {} };
  }

  function makeStatement(sql: string, params: SQLInputValue[] = []): BoundStatement {
    return {
      sql,
      params,
      bind(...values: unknown[]) {
        return makeStatement(sql, values.map(toSqlValue));
      },
      async first<T = Record<string, unknown>>() {
        const res = execStatement(sql, params);
        return (res.results[0] as T | undefined) ?? null;
      },
      async all<T = Record<string, unknown>>() {
        const res = execStatement(sql, params);
        return { results: res.results as T[], success: true, meta: {} };
      },
      async run() {
        return execStatement(sql, params);
      },
    };
  }

  const d1 = {
    prepare(sql: string) {
      return makeStatement(sql);
    },
    async batch(statements: BoundStatement[]) {
      batchCalls++;
      sqlite.exec("BEGIN");
      try {
        const results = statements.map((s) => execStatement(s.sql, s.params));
        sqlite.exec("COMMIT");
        return results;
      } catch (err) {
        sqlite.exec("ROLLBACK");
        throw err;
      }
    },
  } as unknown as D1Database;

  return {
    sqlite,
    d1,
    get batchCalls() {
      return batchCalls;
    },
    close() {
      sqlite.close();
    },
  };
}
