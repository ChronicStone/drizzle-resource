import { is, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { PgAsyncDatabase, PgAsyncTransaction } from "drizzle-orm/pg-core/async";
import { PgDialect, PgTable } from "drizzle-orm/pg-core";
import type { StatementObserver } from "./observe.js";
import type { QueryEngineDb, QueryRequest } from "./types.js";

const searchIndexes = new WeakMap<object, WeakMap<PgTable, Promise<Set<string>>>>();
const tableRows = new WeakMap<
  object,
  WeakMap<PgTable, { at: number; rows: Promise<number | undefined> }>
>();
/** How long a table's row estimate is reused before the catalog is read again. */
const tableRowsTtl = 5 * 60_000;
const dialect = new PgDialect();

/** What a planning statement reports to `onQuery`. */
export interface PlanningObserver {
  observer: StatementObserver;
  request?: QueryRequest;
}

export async function estimatePostgresQuery(
  database: QueryEngineDb,
  query: SQL,
  metric: "Total Cost" | "Plan Rows" = "Total Cost",
  observing?: PlanningObserver,
) {
  if (!isPostgresDatabase(database)) return undefined;
  /* an estimate only picks between equivalent plans, so any failure keeps the ordinary one */
  try {
    const explained = sql`explain (format json) ${query}`;
    const execution = database.execute<{ "QUERY PLAN": unknown }>(explained, "objects");
    const rows = await (observing
      ? observing.observer.raw("plan", observing.request, explained, execution)
      : execution);
    const raw = rows[0]?.["QUERY PLAN"];
    const plans = (typeof raw === "string" ? JSON.parse(raw) : raw) as
      | Array<{ Plan?: Record<string, unknown> }>
      | undefined;
    const value = Array.isArray(plans) ? plans[0]?.Plan?.[metric] : undefined;
    return typeof value === "number" && Number.isFinite(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Read the columns of a table that have a `lower(column)` trigram index, bypassing the cache. */
export async function listPostgresSearchColumns(
  database: QueryEngineDb,
  table: PgTable,
  observing?: PlanningObserver,
) {
  if (!isPostgresDatabase(database)) return new Set<string>();
  const name = dialect.sqlToQuery(sql`${table}`).sql;
  const catalog = sql`
    select distinct attribute.attname as column
    from pg_catalog.pg_index as index
    join pg_catalog.pg_class as relation on relation.oid = index.indrelid
    join pg_catalog.pg_attribute as attribute on attribute.attrelid = relation.oid
    join pg_catalog.pg_opclass as operator on operator.oid = index.indclass[0]
    join pg_catalog.pg_depend as dependency
      on dependency.classid = 'pg_catalog.pg_opclass'::regclass
      and dependency.objid = operator.oid and dependency.deptype = 'e'
    join pg_catalog.pg_extension as extension on extension.oid = dependency.refobjid
    where relation.oid = to_regclass(${name})
      and not relation.relrowsecurity
      and extension.extname = 'pg_trgm'
      and operator.opcname in ('gin_trgm_ops', 'gist_trgm_ops')
      and index.indisvalid and index.indisready and index.indpred is null
      and index.indnkeyatts = 1 and attribute.attnum > 0 and not attribute.attisdropped
      and pg_get_expr(index.indexprs, index.indrelid) in (
        format('lower(%I)', attribute.attname),
        format('lower((%I)::text)', attribute.attname)
      )
  `;
  const execution = database.execute<{ column: string }>(catalog, "objects");
  const rows = await (observing
    ? observing.observer.raw("plan", observing.request, catalog, execution)
    : execution);
  return new Set(rows.map((row) => row.column));
}

/**
 * The trigram-indexed columns of a table, read once per cache key and table. `cacheKey` defaults to
 * the database: a caller's transaction passes the engine's database, so each transaction does not
 * read the catalog again.
 */
export async function probePostgresSearch(
  database: QueryEngineDb,
  table: PgTable,
  observing?: PlanningObserver,
  cacheKey: object = database,
) {
  if (!isPostgresDatabase(database)) return new Set<string>();
  let tables = searchIndexes.get(cacheKey);
  if (!tables) {
    tables = new WeakMap();
    searchIndexes.set(cacheKey, tables);
  }
  const cached = tables.get(table);
  if (cached) return cached;
  const pending = listPostgresSearchColumns(database, table, observing).catch((error: unknown) => {
    tables.delete(table);
    throw error;
  });
  tables.set(table, pending);
  return pending;
}

/**
 * `pg_class.reltuples` of a table: the row count PostgreSQL last recorded with `ANALYZE` or
 * `VACUUM`. It reads one catalog row and never the table. Cached for five minutes per cache key
 * (the database object by default; the engine passes its own database for a caller's transaction)
 * and table, so a table that grows is noticed once the cache expires. `undefined` when PostgreSQL
 * has no estimate (a table never analyzed, a view) or the catalog cannot be read.
 */
export async function estimatePostgresTableRows(
  database: QueryEngineDb,
  table: PgTable,
  observing?: PlanningObserver,
  cacheKey: object = database,
): Promise<number | undefined> {
  if (!isPostgresDatabase(database)) return undefined;
  let tables = tableRows.get(cacheKey);
  if (!tables) {
    tables = new WeakMap();
    tableRows.set(cacheKey, tables);
  }
  const cached = tables.get(table);
  if (cached && Date.now() - cached.at < tableRowsTtl) return cached.rows;
  const name = dialect.sqlToQuery(sql`${table}`).sql;
  const catalog = sql`select reltuples::float8 as rows from pg_catalog.pg_class where oid = to_regclass(${name})`;
  const execution = database.execute<{ rows: unknown }>(catalog, "objects");
  const pending = Promise.resolve(
    observing ? observing.observer.raw("plan", observing.request, catalog, execution) : execution,
  )
    .then((rows) => {
      const value = Number(rows[0]?.rows);
      return Number.isFinite(value) && value > 0 ? value : undefined;
    })
    .catch(() => {
      // An estimate only picks between equivalent plans.
      tables.delete(table);
      return undefined;
    });
  tables.set(table, { at: Date.now(), rows: pending });
  return pending;
}

/** What `pg_stats` records for one column, from the last `ANALYZE`. */
export interface PostgresColumnStats {
  /**
   * Distinct values: a positive number is a count, a negative one a fraction of the rows (`-1`
   * means every row differs). `NULL` is not one of them.
   */
  distinct: number;
  /** Fraction of the rows that hold `NULL`. */
  nullFraction: number;
}

const columnStats = new WeakMap<
  object,
  WeakMap<PgTable, { at: number; stats: Promise<Map<string, PostgresColumnStats>> }>
>();

/**
 * `pg_stats.n_distinct` and `null_frac` of every analyzed column of a table, by column name. One
 * catalog read per cache key and table, reused for five minutes like the row estimate. Empty when
 * the table was never analyzed or the catalog cannot be read: a statistic only picks between
 * equivalent plans.
 */
export async function estimatePostgresColumnStats(
  database: QueryEngineDb,
  table: PgTable,
  observing?: PlanningObserver,
  cacheKey: object = database,
): Promise<Map<string, PostgresColumnStats>> {
  if (!isPostgresDatabase(database)) return new Map();
  let tables = columnStats.get(cacheKey);
  if (!tables) {
    tables = new WeakMap();
    columnStats.set(cacheKey, tables);
  }
  const cached = tables.get(table);
  if (cached && Date.now() - cached.at < tableRowsTtl) return cached.stats;
  const name = dialect.sqlToQuery(sql`${table}`).sql;
  const catalog = sql`
    select stats.attname as column, stats.n_distinct::float8 as distinct,
      stats.null_frac::float8 as nulls
    from pg_catalog.pg_stats as stats
    join pg_catalog.pg_class as relation on relation.relname = stats.tablename
    join pg_catalog.pg_namespace as space
      on space.oid = relation.relnamespace and space.nspname = stats.schemaname
    where relation.oid = to_regclass(${name}) and not stats.inherited
  `;
  const execution = database.execute<{ column: string; distinct: unknown; nulls: unknown }>(
    catalog,
    "objects",
  );
  const pending = Promise.resolve(
    observing ? observing.observer.raw("plan", observing.request, catalog, execution) : execution,
  )
    .then((rows) => {
      const stats = new Map<string, PostgresColumnStats>();
      for (const row of rows) {
        const distinct = Number(row.distinct);
        const nullFraction = Number(row.nulls);
        if (Number.isFinite(distinct) && distinct !== 0 && Number.isFinite(nullFraction))
          stats.set(row.column, { distinct, nullFraction });
      }
      return stats;
    })
    .catch(() => {
      tables.delete(table);
      return new Map<string, PostgresColumnStats>();
    });
  tables.set(table, { at: Date.now(), stats: pending });
  return pending;
}

export function isPostgresDatabase(database: QueryEngineDb) {
  return is(database, PgAsyncDatabase);
}

export async function withScanDatabase<TResult>(
  database: QueryEngineDb,
  consume: (database: QueryEngineDb) => Promise<TResult>,
): Promise<TResult> {
  if (!isPostgresDatabase(database)) return consume(database);
  if (is(database, PgAsyncTransaction)) {
    const [settings] = await database.execute(
      sql`select current_setting('transaction_isolation') as isolation`,
      "objects",
    );
    if (settings?.isolation !== "repeatable read" && settings?.isolation !== "serializable") {
      throw new Error("A scan requires a repeatable-read or serializable transaction");
    }
    return consume(database);
  }
  return database.transaction((transaction) => consume(transaction), {
    isolationLevel: "repeatable read",
    accessMode: "read only",
  });
}

export async function scanPostgresCursor<TResult>(
  options: {
    db: QueryEngineDb;
    query: SQL;
    batchSize: number;
    signal?: AbortSignal;
    observing?: PlanningObserver;
  },
  consume: (batches: AsyncIterable<Record<string, unknown>[]>) => Promise<TResult>,
): Promise<TResult> {
  const database = options.db;
  if (!is(database, PgAsyncTransaction)) {
    throw new Error("A PostgreSQL cursor requires a transaction");
  }
  const transaction = database;
  options.signal?.throwIfAborted();
  const name = sql.identifier(`resource_scan_${crypto.randomUUID().replaceAll("-", "")}`);
  const { observing } = options;
  /** A scan reports its cursor statements as `scan`: declare, each fetch, close. */
  function execute<TRows = unknown>(statement: SQL, mapping?: "objects"): PromiseLike<TRows> {
    const execution = (
      mapping ? transaction.execute(statement, mapping) : transaction.execute(statement)
    ) as PromiseLike<TRows>;
    return observing
      ? observing.observer.raw("scan", observing.request, statement, execution)
      : execution;
  }
  await execute(sql`declare ${name} no scroll cursor for ${options.query}`);
  let active = true;
  let failed = false;
  async function* read() {
    while (true) {
      if (!active) throw new Error("Scan batches cannot be read outside the scan callback");
      options.signal?.throwIfAborted();
      const rows = await execute<Record<string, unknown>[]>(
        sql`fetch forward ${sql.raw(String(options.batchSize))} from ${name}`,
        "objects",
      );
      options.signal?.throwIfAborted();
      if (rows.length === 0) return;
      yield rows;
      if (rows.length < options.batchSize) return;
    }
  }
  const batches = read();
  try {
    return await consume(batches);
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    active = false;
    await batches.return();
    const closing = Promise.resolve(execute(sql`close ${name}`));
    if (failed) await closing.catch(() => undefined);
    else await closing;
  }
}

/**
 * A transaction the caller passed in (`db: tx`). It has one connection, so the engine runs its
 * statements one after the other there instead of overlapping them.
 */
export function isCallerTransaction(database: QueryEngineDb) {
  return is(database, PgAsyncTransaction);
}
