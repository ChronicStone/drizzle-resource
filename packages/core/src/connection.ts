import type { QueryEngineDb } from "./types.js";

/** The database `engine.connect(db)` attached, per engine config. */
const connections = new WeakMap<object, QueryEngineDb>();

export function connectEngine(config: object, db: QueryEngineDb) {
  connections.set(config, db);
}

/** The database a call runs on when it passes none: the connected one, else the engine's own. */
export function defaultDatabase(config: { db: QueryEngineDb }): QueryEngineDb {
  return connections.get(config) ?? config.db;
}

/**
 * `drizzle.mock()` gives an engine its types and builds SQL, but runs nothing. A query that would
 * run on it fails here, with what to do, instead of deep inside drizzle.
 */
export function assertRunnable(db: QueryEngineDb) {
  // `drizzle.mock()` sets `$client` to an empty plain object; every real driver sets a client.
  const client = (db as { $client?: unknown }).$client;
  if (
    client !== null &&
    typeof client === "object" &&
    Object.getPrototypeOf(client) === Object.prototype &&
    Object.keys(client).length === 0
  ) {
    throw new Error(
      "This engine has no database connection yet: call engine.connect(db) once the connection exists (the NestJS module does it at boot), or pass db to this call",
    );
  }
}
