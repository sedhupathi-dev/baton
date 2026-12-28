import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { SqliteDatabase, SqliteStatement } from "kysely";

function toInput(value: unknown): SQLInputValue {
  if (
    value === null ||
    typeof value === "number" ||
    typeof value === "bigint" ||
    typeof value === "string" ||
    value instanceof Uint8Array
  ) {
    return value;
  }
  throw new TypeError(`SQLite can't store a ${typeof value} directly; convert it in the repository (got ${String(value)})`);
}
const inputs = (params: ReadonlyArray<unknown>) => params.map(toInput);

/**
 * Adapts Node's built-in SQLite to the small interface Kysely's SQLite dialect expects. Values that SQLite can't
 * store are refused here instead of being silently converted, so repositories stay explicit about booleans and dates.
 */
export function kyselyDatabase(db: DatabaseSync): SqliteDatabase {
  return {
    close: () => db.close(),
    prepare(sql): SqliteStatement {
      const stmt = db.prepare(sql);
      return {
        reader: stmt.columns().length > 0,
        all: (params) => stmt.all(...inputs(params)),
        run: (params) => stmt.run(...inputs(params)),
        iterate: (params) => stmt.iterate(...inputs(params)),
      };
    },
  };
}
