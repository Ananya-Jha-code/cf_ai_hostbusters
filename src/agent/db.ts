// The repository's view of SQLite (DESIGN §10): synchronous exec and a
// transaction. Backed by Durable Object storage; tests run on the real
// thing (Workers integration tests), so there is one implementation.

export type SqlValue = string | number | null;

export interface Db {
  /** Runs one statement and returns every row. */
  exec<T = Record<string, SqlValue>>(sql: string, ...params: SqlValue[]): T[];
  /**
   * Runs `fn` in one transaction: a throw rolls back every write made in
   * it. Not reentrant: repository functions that must join a caller's
   * transaction come in a `…Within` form that does not open one.
   */
  transaction<T>(fn: () => T): T;
}

export function storageDb(storage: DurableObjectStorage): Db {
  return {
    exec<T>(sql: string, ...params: SqlValue[]): T[] {
      return storage.sql.exec(sql, ...params).toArray() as T[];
    },
    transaction<T>(fn: () => T): T {
      return storage.transactionSync(fn);
    }
  };
}
