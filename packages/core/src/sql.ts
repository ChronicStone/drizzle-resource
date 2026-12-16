import type { Projection } from "./models.js";
import { resolveSummarySelection } from "./summary.js";
import {
  and,
  asc,
  desc,
  eq,
  exists,
  gt,
  isNotNull,
  isNull,
  like,
  lt,
  or,
  sql,
  SQL,
  isSQLWrapper,
  is,
  inArray,
} from "drizzle-orm";
import { getColumns, getTableName } from "drizzle-orm";
import { getTableConfig, IndexedColumn, PgColumn, PgDialect, PgTable } from "drizzle-orm/pg-core";
import type { SQLWrapper } from "drizzle-orm";

import type {
  FieldRegistryEntry,
  FieldRegistryRelationStep,
  GenericObject,
  QueryEngineConfig,
  QueryEngineDb,
  QueryEngineSchema,
  QueryFacetRequest,
  QueryFacetsResponse,
  QueryFilterCondition,
  QueryFilterGroup,
  QueryFilterInput,
  QueryFilterNode,
  QueryIdsSubquery,
  QueryRelationsConfig,
  QueryRelationsSubset,
  QueryRequest,
  QueryPageCount,
  QueryPageInfo,
  QueryResource,
  QueryResourceUtils,
  QueryRootKey,
  QueryWith,
} from "./types.js";
import { decodeCursor, encodeCursor } from "./cursor.js";
import { pageQueryHooks } from "./plan-hook.js";
import {
  estimatePostgresColumnStats,
  estimatePostgresQuery,
  estimatePostgresTableRows,
  isCallerTransaction,
  isPostgresDatabase,
  probePostgresSearch,
  scanPostgresCursor,
} from "./postgres.js";
import { isAboveCap, skippedFacets } from "./capped.js";
import { assertRunnable, defaultDatabase } from "./connection.js";
import { indexedSearchPageRows, probeLimit } from "./contracts.js";
import { createStatementObserver } from "./observe.js";
import type { CapturedStatement, QueryObserver } from "./observe.js";

/** What the probe of a steered search found: `truncated` when it stopped at its limit. */
interface SearchProbe {
  found: number;
  truncated: boolean;
}

/** Most statements of one request that run at the same time when facets are split. */
const maxSplitStatements = 4;

/**
 * Most groups a single-pass facet statement may build: the product of the distinct values of its
 * columns. Below it, summing the groups once per facet costs less than a millisecond.
 */
const maxSinglePassGroups = 4_096;

/**
 * Lets `limit` tasks run at a time; the others wait for a slot. After the first failure the ones
 * that have not started never start.
 */
function createStatementSlots(limit: number) {
  let active = 0;
  let failed = false;
  const waiting: Array<() => void> = [];
  return {
    async run<TResult>(task: () => Promise<TResult>): Promise<TResult> {
      if (active < limit) active += 1;
      else await new Promise<void>((resolve) => waiting.push(resolve));
      try {
        if (failed) return undefined as TResult;
        return await task();
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        const next = waiting.shift();
        if (next) next();
        else active -= 1;
      }
    },
  };
}
type StatementSlots = ReturnType<typeof createStatementSlots>;

function isExactCount(count: QueryPageCount) {
  return count.count === "exact" || (count.count === "capped" && count.exact);
}

/** Per resource, the utils of each database it ran on without a tap or a capture. */
const utilsCache = new WeakMap<
  object,
  WeakMap<object, { utils: unknown; onQuery: QueryObserver | undefined }>
>();
const scopeFilterNodes = new WeakSet<QueryFilterNode>();
/** Conditions compared exactly, whatever `filters.caseSensitive` says: `findById`'s own. */
const exactConditions = new WeakSet<QueryFilterCondition>();

/**
 * Compare this condition exactly, as stored, even on a text column outside
 * `filters.caseSensitive`. `findById` marks its ID condition so a text primary key keeps its index.
 */
export function markExactCondition<TCondition extends QueryFilterCondition>(
  condition: TCondition,
): TCondition {
  exactConditions.add(condition);
  return condition;
}
const uniqueKeysCache = new WeakMap<PgTable, string[][]>();
const postgresDialect = new PgDialect();

function getUniqueKeys(table: unknown): string[][] {
  if (!is(table, PgTable)) return [];
  const cached = uniqueKeysCache.get(table);
  if (cached) return cached;
  const metadata = getTableConfig(table);
  const keys = [
    ...metadata.columns
      .filter((column) => column.primary || column.isUnique)
      .map((column) => [column.name]),
    ...metadata.primaryKeys.map((key) => key.columns.map((column) => column.name)),
    ...metadata.uniqueConstraints.map((key) => key.columns.map((column) => column.name)),
    ...metadata.indexes.flatMap(({ config: index }) =>
      index.unique &&
      !index.where &&
      !index.only &&
      index.columns.every((column) => is(column, IndexedColumn))
        ? [index.columns.map((column) => (column as IndexedColumn).name)]
        : [],
    ),
  ];
  uniqueKeysCache.set(table, keys);
  return keys;
}

function columnsAreUnique(table: unknown, columns: readonly unknown[]) {
  const names = new Set(
    columns.filter((column) => is(column, PgColumn)).map((column) => column.name),
  );
  return getUniqueKeys(table).some((key) => key.length > 0 && key.every((name) => names.has(name)));
}

function normalizeString(value: unknown) {
  return String(value ?? "").toLowerCase();
}

function isArrayColumn(column: any): boolean {
  return column?.columnType === "PgArray" || (column?.dimensions ?? 0) > 0;
}

/** Null, `''` on text, or an empty array. */
function buildEmptyPredicate(column: any, text: boolean): SQL {
  if (isArrayColumn(column)) return sql`(${column} is null or cardinality(${column}) = 0)`;
  if (text) return sql`(${column} is null or ${column} = '')`;
  return sql`${column} is null`;
}

function isTextColumn(column: any): boolean {
  const t = column?.columnType;
  return t === "PgVarchar" || t === "PgText" || t === "PgChar" || t === "PgCitext";
}

/** What a search term can match in one field. */
type SearchMatch =
  | { kind: "impossible" }
  | { kind: "exact"; predicate: SQL }
  | { kind: "contains" };

const containsMatch: SearchMatch = { kind: "contains" };
const impossibleMatch: SearchMatch = { kind: "impossible" };
const integerColumnTypes = new Set([
  "PgInteger",
  "PgSmallInt",
  "PgBigInt53",
  "PgBigInt64",
  "PgSerial",
  "PgSmallSerial",
  "PgBigSerial53",
  "PgBigSerial64",
]);
const uuidText = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Parse the PostgreSQL `LIKE` pattern `%${normalized}%` (default escape `\`) into:
 * - `literals`: every character that must appear literally in any matching string
 * - `minLength`: minimum length a matching string must have (`literals.length` + unescaped `_`)
 * - `hasWildcard`: whether `normalized` itself holds any `%`, `_` or `\`
 * - `regex`: an exact JS RegExp matching the same strings as PostgreSQL `LIKE`
 */
function parseLikePattern(normalized: string) {
  const full = `%${normalized}%`;
  let literals = "";
  let minLength = 0;
  let regexSrc = "";
  for (let i = 0; i < full.length; i++) {
    const ch = full[i]!;
    if (ch === "\\" && i + 1 < full.length) {
      const escaped = full[++i]!;
      literals += escaped;
      minLength += 1;
      regexSrc += escaped.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      continue;
    }
    if (ch === "%") {
      regexSrc += ".*";
      continue;
    }
    if (ch === "_") {
      minLength += 1;
      regexSrc += ".";
      continue;
    }
    literals += ch;
    minLength += 1;
    regexSrc += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return {
    literals,
    minLength,
    hasWildcard: /[%_\\]/.test(normalized),
    regex: new RegExp(`^${regexSrc}$`, "s"),
  };
}

/**
 * What a substring search, `lower(column::text) like '%term%'`, can match in a PostgreSQL column
 * whose text form is fixed: a `uuid` prints as 36 lowercase hex digits and dashes, an integer as
 * digits after an optional minus sign, a boolean as `true` or `false`, an enum as one of its
 * labels. A term those forms cannot contain matches no row (`impossible`); a term that names whole
 * values becomes an equality the column's index can answer (`exact`). LIKE wildcards (`%`, `_`,
 * `\`) are respected: literal characters (such as `@` in `alice_smith@example.com`) still rule out
 * impossible column types without false pruning when a wildcard could match.
 */
function classifySearchField(entry: FieldRegistryEntry, value: string): SearchMatch {
  const column = entry.column;
  if (entry.virtual || !is(column, PgColumn) || isArrayColumn(column)) return containsMatch;
  const normalized = normalizeString(value);
  if (normalized.length === 0) return containsMatch;
  const { literals, minLength, hasWildcard, regex } = parseLikePattern(normalized);
  const type = column.columnType;
  if (type === "PgUUID") {
    if (minLength > 36 || /[^0-9a-f-]/.test(literals)) return impossibleMatch;
    return !hasWildcard && uuidText.test(normalized)
      ? { kind: "exact", predicate: eq(column, normalized) }
      : containsMatch;
  }
  if (integerColumnTypes.has(type)) {
    return /^-?[0-9]*$/.test(literals) ? containsMatch : impossibleMatch;
  }
  if (type === "PgBoolean") {
    const yes = hasWildcard ? regex.test("true") : "true".includes(normalized);
    const no = hasWildcard ? regex.test("false") : "false".includes(normalized);
    if (yes && no) return { kind: "exact", predicate: isNotNull(column) };
    if (yes) return { kind: "exact", predicate: sql`${column} = true` };
    if (no) return { kind: "exact", predicate: sql`${column} = false` };
    return impossibleMatch;
  }
  if (type === "PgEnumColumn" || type === "PgEnumObjectColumn") {
    const labels = ((column as { enumValues?: unknown }).enumValues ?? []) as unknown[];
    // `lower()` folds non-ASCII letters by the database's locale, which JavaScript cannot repeat:
    // only printable ASCII labels are matched here.
    if (
      labels.length === 0 ||
      !labels.every((label) => typeof label === "string" && /^[ -~]*$/.test(label))
    )
      return containsMatch;
    const matched = (labels as string[]).filter((label) =>
      hasWildcard ? regex.test(label.toLowerCase()) : label.toLowerCase().includes(normalized),
    );
    if (matched.length === 0) return impossibleMatch;
    return {
      kind: "exact",
      predicate: matched.length === 1 ? eq(column, matched[0]) : inArray(column, matched),
    };
  }
  return containsMatch;
}

/** Whether an index can find `column`'s values: a unique key or a B-tree index starts with it. */
function columnStartsIndex(table: unknown, column: unknown) {
  if (!is(table, PgTable) || !is(column, PgColumn)) return false;
  if (getUniqueKeys(table).some((key) => key[0] === column.name)) return true;
  return getTableConfig(table).indexes.some(({ config: index }) => {
    const first = index.columns[0];
    return (
      !index.where &&
      (index.method ?? "btree") === "btree" &&
      is(first, IndexedColumn) &&
      first.name === column.name
    );
  });
}

function normalizeScopeInput<TField extends string>(
  input: QueryFilterInput<TField>,
): QueryFilterNode<TField> | undefined {
  if (!input) return undefined;
  if (Array.isArray(input)) {
    return {
      type: "group",
      combinator: "and",
      children: input,
    };
  }
  return input;
}

export function normalizeFilters<TField extends string>(
  filters: QueryFilterInput<TField>,
): QueryFilterGroup<TField> {
  const normalized = normalizeScopeInput(filters);
  if (!normalized) {
    return {
      type: "group",
      combinator: "and",
      children: [],
    };
  }

  return normalized.type === "group" && normalized.combinator === "and"
    ? normalized
    : {
        type: "group",
        combinator: "and",
        children: [normalized],
      };
}

function mergeScopeFilters<TField extends string>(
  scopeFilters: QueryFilterInput<TField>,
  requestFilters: QueryRequest["filters"],
): QueryRequest["filters"] {
  const requestChildren = [...normalizeFilters(requestFilters).children];
  const normalizedScope = normalizeScopeInput(scopeFilters);
  if (!normalizedScope) return requestChildren;
  const scope = { ...normalizedScope };
  scopeFilterNodes.add(scope);
  return [scope, ...requestChildren];
}

function resolveRelationColumn(value: unknown): SQLWrapper {
  if (isSQLWrapper(value)) return value;

  if (value === null || typeof value !== "object" || !("_" in value)) {
    throw new TypeError("Drizzle relation metadata did not resolve to a SQL wrapper");
  }

  const metadata = value._;
  if (
    metadata === null ||
    typeof metadata !== "object" ||
    !("column" in metadata) ||
    !isSQLWrapper(metadata.column)
  ) {
    throw new TypeError("Drizzle relation metadata did not resolve to a SQL wrapper");
  }

  return metadata.column;
}

function resolveRelationColumns(columns: readonly unknown[]) {
  return columns.map(resolveRelationColumn);
}

function eqColumns(sourceColumns: readonly unknown[], targetColumns: readonly unknown[]) {
  const source = resolveRelationColumns(sourceColumns);
  const target = resolveRelationColumns(targetColumns);
  const predicates = source.map((sourceColumn, index) => eq(sourceColumn, target[index]!));
  return and(...predicates) ?? sql`true`;
}

function isEmptinessOperator(operator: QueryFilterCondition["operator"]) {
  return operator === "isEmpty" || operator === "isNotEmpty";
}

function collectConditionFields(node: QueryFilterNode, fields: string[]) {
  if (node.type === "condition") {
    fields.push(node.key);
    return;
  }

  for (const child of node.children) collectConditionFields(child, fields);
}

function collectConditionFieldsFromFilters(filters: QueryRequest["filters"], fields: string[]) {
  for (const node of filters) collectConditionFields(node, fields);
}

/**
 * Relations (by first step) that a filter tests for emptiness. Rows with no related row are the
 * ones `isEmpty` looks for, so every condition on such a relation reads it through EXISTS:
 * a join would drop those rows before an `or` could keep them.
 */
function collectEmptinessRelations(
  resource: QueryResource<any, any, any, any, any, any, any>,
  node: QueryFilterNode,
  relations = new Set<string>(),
) {
  if (node.type === "group") {
    for (const child of node.children) collectEmptinessRelations(resource, child, relations);
    return relations;
  }
  const first = isEmptinessOperator(node.operator)
    ? resource.fields.get(node.key)?.relationPath[0]
    : undefined;
  if (first) relations.add(first.path);
  return relations;
}

function readsThroughExists(entry: FieldRegistryEntry, relations: ReadonlySet<string>) {
  const first = entry.relationPath[0];
  return first !== undefined && relations.has(first.path);
}

function buildOuterJoins(
  resource: QueryResource<any, any, any, any, any, any, any>,
  request: QueryRequest,
) {
  const filterFields: string[] = [];
  collectConditionFieldsFromFilters(request.filters, filterFields);
  const emptiness = new Set<string>();
  for (const node of request.filters) collectEmptinessRelations(resource, node, emptiness);
  const requestedFields = [
    ...filterFields.filter((path) => {
      const entry = resource.fields.get(path);
      return !entry || !readsThroughExists(entry, emptiness);
    }),
    ...request.sorting.map((rule) => rule.key),
  ];

  const relationSteps = new Map<string, FieldRegistryRelationStep>();
  for (const path of requestedFields) {
    const entry = resource.fields.get(path);
    if (!entry) continue;
    for (const step of entry.outerJoinSteps) {
      relationSteps.set(step.path, step);
    }
  }

  return Array.from(relationSteps.values());
}

function stripFacetKeyFromNode(
  node: QueryFilterNode,
  facetKey: string,
): QueryFilterNode | undefined {
  if (scopeFilterNodes.has(node)) return node;
  if (node.type === "condition") {
    return node.key === facetKey ? undefined : node;
  }

  const children = node.children
    .map((child) => stripFacetKeyFromNode(child, facetKey))
    .filter((child): child is QueryFilterNode => child !== undefined);

  return {
    ...node,
    children,
  };
}

/** Whether a condition of the request, outside its scope, filters on `key`. */
function filtersReference(nodes: readonly QueryFilterNode[], key: string): boolean {
  return nodes.some((node) => {
    if (scopeFilterNodes.has(node)) return false;
    return node.type === "condition" ? node.key === key : filtersReference(node.children, key);
  });
}

function applyFacetMode(request: QueryRequest, facet: QueryFacetRequest): QueryRequest {
  if (facet.mode !== "exclude-self") return request;

  const normalizedFilters = normalizeFilters(request.filters);
  const strippedFilters = stripFacetKeyFromNode(normalizedFilters, facet.key);

  return {
    ...request,
    filters:
      strippedFilters && strippedFilters.type === "group"
        ? strippedFilters.children
        : strippedFilters
          ? [strippedFilters]
          : [],
  };
}

function buildFacetValuePredicate(column: any, search: string | undefined) {
  const normalized = normalizeString(search);
  if (normalized.length === 0) return undefined;
  return like(sql`lower(cast(${column} as text))`, `%${normalized}%`);
}

function dedupeIds<TId>(ids: TId[]): TId[] {
  if (ids.length <= 1) return ids;

  const seen = new Set<TId>();
  const deduped: TId[] = [];

  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    deduped.push(id);
  }

  return deduped;
}

/**
 * Joins a relation path. To-one steps are LEFT joins: sorting or selecting an optional linked
 * field never hides the rows that have no linked row. `inner` lists the steps that must match,
 * such as a facet's own path, whose buckets only count rows that hold the relation.
 */
function joinRelationSteps(
  query: any,
  schema: QueryEngineConfig["schema"],
  relationSteps: FieldRegistryRelationStep[],
  inner: ReadonlySet<string> = new Set(),
) {
  for (const step of relationSteps) {
    const join = step.relationType === "many" || inner.has(step.path) ? "innerJoin" : "leftJoin";
    query = query[join](
      (schema as any)[step.targetTableName],
      eqColumns(step.sourceColumns, step.targetColumns),
    );
  }

  return query;
}

function buildExistsCondition(
  db: QueryEngineConfig["db"],
  schema: QueryEngineConfig["schema"],
  entry: FieldRegistryEntry,
  predicate: SQL,
  firstRelationIndex = entry.firstManyIndex,
) {
  if (firstRelationIndex < 0) return predicate;

  const firstStep = entry.relationPath[firstRelationIndex];
  if (!firstStep) {
    throw new Error(`Invalid relation path for field "${entry.path}"`);
  }

  let query: any = (db as any)
    .select({ one: sql<number>`1` })
    .from((schema as any)[firstStep.targetTableName]);

  const correlationCondition = eqColumns(firstStep.sourceColumns, firstStep.targetColumns);

  for (let index = firstRelationIndex + 1; index < entry.relationPath.length; index++) {
    const step = entry.relationPath[index];
    if (!step) {
      throw new Error(`Invalid relation step while resolving field "${entry.path}"`);
    }

    query = query.innerJoin(
      (schema as any)[step.targetTableName],
      eqColumns(step.sourceColumns, step.targetColumns),
    );
  }

  query = query.where(and(correlationCondition, predicate));
  return exists(query);
}

export function buildFieldRegistry<
  TDb extends { query: Record<string, { findMany: (args?: any) => Promise<any[]> }> },
  TSchema extends QueryEngineSchema,
  TRelations extends Record<string, { relations?: Record<string, any> }>,
  TRoot extends QueryRootKey<TDb, TSchema>,
  TWith extends QueryRelationsConfig<TRelations, TRoot> | undefined,
>(
  config: QueryEngineConfig<TDb, TSchema, TRelations>,
  root: TRoot,
  withClause: TWith,
  options: {
    hidden?: readonly string[];
    nonFilterable?: readonly string[];
    nonSortable?: readonly string[];
  },
) {
  const hidden = new Set<string>((options.hidden ?? []) as readonly string[]);
  const nonFilterable = new Set<string>((options.nonFilterable ?? []) as readonly string[]);
  const nonSortable = new Set<string>((options.nonSortable ?? []) as readonly string[]);
  const registry = new Map<string, FieldRegistryEntry>();

  function registerColumns(
    prefix: string[],
    tableName: string,
    source: "root" | "relation",
    relationPath: FieldRegistryRelationStep[],
  ) {
    const columns = getColumns((config.schema as any)[tableName]);
    const virtuals = config.models?.[tableName]?.virtual ?? {};
    const fields = {
      ...columns,
      ...Object.fromEntries(
        Object.entries(virtuals).map(([key, field]) => [
          key,
          field.resolve((config.schema as any)[tableName], { db: config.db }),
        ]),
      ),
    };
    for (const columnName of Object.keys(fields)) {
      const path = [...prefix, columnName].join(".");
      if (hidden.has(path)) continue;

      const firstManyIndex = relationPath.findIndex((step) => step.relationType === "many");
      const outerJoinSteps = relationPath.slice(
        0,
        firstManyIndex === -1 ? relationPath.length : firstManyIndex,
      );

      registry.set(path, {
        path,
        source,
        column: fields[columnName],
        virtual: virtuals[columnName],
        tableName,
        relationPath,
        firstManyIndex,
        outerJoinSteps,
        isManyPath: firstManyIndex !== -1,
        sortable: firstManyIndex === -1,
      });
    }
  }

  function walkRelations(
    prefix: string[],
    currentRoot: string,
    currentWith: Record<string, unknown> | undefined,
    relationPath: FieldRegistryRelationStep[],
  ) {
    if (!currentWith) return;

    const currentRelations = (
      config.relations as Record<string, { relations?: Record<string, any> }>
    )[currentRoot]?.relations;
    if (!currentRelations) return;

    for (const [relationName, relationConfig] of Object.entries(currentWith)) {
      const relation = currentRelations[relationName];
      if (!relation) continue;

      const targetRoot = relation.targetTableName as string;
      const relationPrefix = [...prefix, relationName];
      const nextRelationPath = [
        ...relationPath,
        {
          path: relationPrefix.join("."),
          relationName,
          relationType: relation.relationType,
          sourceTableName: currentRoot,
          targetTableName: targetRoot,
          sourceColumns: resolveRelationColumns(relation.sourceColumns),
          targetColumns: resolveRelationColumns(relation.targetColumns),
        } satisfies FieldRegistryRelationStep,
      ];

      registerColumns(relationPrefix, targetRoot, "relation", nextRelationPath);

      const nestedWith =
        relationConfig && typeof relationConfig === "object" && "with" in relationConfig
          ? ((relationConfig as { with?: Record<string, unknown> }).with ?? undefined)
          : undefined;

      walkRelations(relationPrefix, targetRoot, nestedWith, nextRelationPath);
    }
  }

  registerColumns([], root, "root", []);
  walkRelations([], root, withClause as Record<string, unknown> | undefined, []);

  for (const key of nonFilterable) {
    registry.delete(key);
  }

  for (const key of nonSortable) {
    const entry = registry.get(key);
    if (!entry) continue;
    registry.set(key, {
      ...entry,
      sortable: false,
    });
  }

  return registry;
}

export function createQueryResourceUtils<
  TDb extends QueryEngineConfig["db"],
  TSchema extends QueryEngineConfig["schema"],
  TRelations extends QueryEngineConfig["relations"],
  TRoot extends QueryRootKey<TDb, TSchema>,
  TWith extends QueryWith<TDb, TSchema, TRoot> | undefined,
  TContext extends GenericObject,
  TRow extends GenericObject,
>(
  config: QueryEngineConfig<TDb, TSchema, TRelations>,
  {
    resource,
    db: database = defaultDatabase(config),
    tap,
    capture,
  }: {
    resource: QueryResource<TDb, TSchema, TRelations, TRoot, TWith, TContext, TRow>;
    db?: QueryEngineDb;
    /** Also sees every statement, next to the engine's `onQuery`. */
    tap?: QueryObserver;
    /** A dry run: stage statements are captured here instead of being executed. */
    capture?: CapturedStatement[];
  },
): QueryResourceUtils<TRow, TWith> {
  const shared = tap === undefined && capture === undefined;
  if (capture === undefined) assertRunnable(database);
  const cacheable = shared && database === defaultDatabase(config);
  // The observer is built with the engine's `onQuery`: a later `engine.connect` that changes it
  // builds the utils again.
  const cached = cacheable ? utilsCache.get(resource)?.get(database) : undefined;
  if (cached && cached.onQuery === config.onQuery)
    return cached.utils as QueryResourceUtils<TRow, TWith>;
  const observer = createStatementObserver(String(resource.key), [config.onQuery, tap], {
    ignoreFilter: isScopeFilterNode,
    capture,
  });
  if (database !== config.db && config.models) {
    resource = {
      ...resource,
      fields: new Map(
        [...resource.fields].map(([key, entry]) => [
          key,
          entry.virtual
            ? {
                ...entry,
                column: entry.virtual.resolve((config.schema as any)[entry.tableName], {
                  db: database,
                }),
              }
            : entry,
        ]),
      ),
    };
  }
  const rootTable = (config.schema as any)[resource.key];
  // A caller's transaction runs on the engine's database: it reuses that database's catalog reads
  // (trigram indexes, row estimates, column statistics) instead of reading them once per transaction.
  const catalogKey: object = isCallerTransaction(database) ? defaultDatabase(config) : database;
  const uniqueRootId = columnsAreUnique(rootTable, [rootTable.id]) && rootTable.id.notNull;
  const indexedSearchColumns = new Set<PgColumn>();
  const searchPlans = new WeakMap<QueryRequest, Promise<void>>();
  const indexedSearchRequests = new WeakSet<QueryRequest>();
  /** Searches whose plan the probe chooses: every searched column has a trigram index. */
  const steeredSearches = new WeakSet<QueryRequest>();
  /** Indexed searches whose union branches stop after this many distinct roots (the probe). */
  const branchLimits = new WeakMap<QueryRequest, number>();
  const probes = new WeakMap<QueryRequest, Promise<SearchProbe>>();

  function resolveField(path: string) {
    return resource.fields.get(path);
  }

  function buildScalarCondition(column: any, condition: QueryFilterCondition): SQL {
    const text = isTextColumn(column) || resolveField(condition.key)?.virtual?.kind === "text";
    const caseSensitiveFields: ReadonlySet<string> = resource.queryConfig.filters.caseSensitive;
    const caseSensitive = caseSensitiveFields.has(condition.key) || exactConditions.has(condition);
    function matchValues(values: unknown[]): SQL {
      if (values.length > 1 && values.every((value) => typeof value === "string")) {
        return text && !caseSensitive
          ? inArray(sql`lower(${column})`, values.map(normalizeString))
          : inArray(column, values);
      }
      if (values.length > 1 && values.every((value) => typeof value === "number"))
        return inArray(column, values);
      return (
        or(
          ...values.map((value) => {
            if (typeof value === "boolean")
              return sql`${column} = ${value ? sql`true` : sql`false`}`;
            if (typeof value === "string" && text && !caseSensitive)
              return eq(sql`lower(${column})`, normalizeString(value));
            return eq(column, value);
          }),
        ) ?? sql`false`
      );
    }
    switch (condition.operator) {
      case "contains":
        return text
          ? like(sql`lower(${column})`, `%${normalizeString(condition.value)}%`)
          : like(sql`lower(cast(${column} as text))`, `%${normalizeString(condition.value)}%`);
      case "is": {
        const scalar = Array.isArray(condition.value) ? condition.value[0] : condition.value;
        if (typeof scalar === "boolean")
          return sql`${column} = ${scalar ? sql.raw("true") : sql.raw("false")}`;
        if (scalar === null) return isNull(column as any);
        return typeof scalar === "string"
          ? text && !caseSensitive
            ? eq(sql`lower(${column})`, normalizeString(scalar))
            : eq(column, scalar as any)
          : eq(column, scalar as any);
      }
      case "isAnyOf":
        return matchValues(Array.isArray(condition.value) ? condition.value : [condition.value]);
      case "isNot": {
        // Every listed value is excluded; a listed null also excludes empty rows.
        const values = Array.isArray(condition.value) ? condition.value : [condition.value];
        const listed = values.filter((value) => value !== null && value !== undefined);
        const excludesNull = listed.length < values.length;
        if (!listed.length) return isNotNull(column as any);
        const matches = matchValues(listed);
        const excluded = sql`not (${matches})`;
        return excludesNull ? (and(isNotNull(column as any), excluded) as SQL) : excluded;
      }
      case "isEmpty":
        return buildEmptyPredicate(column, text);
      case "isNotEmpty":
        return sql`not (${buildEmptyPredicate(column, text)})`;
      case "gt":
      case "after":
        return sql`${column} > ${condition.value as any}`;
      case "gte":
        return sql`${column} >= ${condition.value as any}`;
      case "lt":
      case "before":
        return sql`${column} < ${condition.value as any}`;
      case "lte":
        return sql`${column} <= ${condition.value as any}`;
      case "between": {
        if (
          !condition.value ||
          typeof condition.value !== "object" ||
          Array.isArray(condition.value)
        ) {
          return sql`false`;
        }

        const from = (condition.value as Record<string, unknown>).from;
        const to = (condition.value as Record<string, unknown>).to;
        if (from !== undefined && to !== undefined)
          return sql`${column} between ${from as any} and ${to as any}`;
        if (from !== undefined) return sql`${column} >= ${from as any}`;
        if (to !== undefined) return sql`${column} <= ${to as any}`;
        return sql`true`;
      }
      default:
        return sql`true`;
    }
  }

  function compileCondition(
    condition: QueryFilterCondition,
    emptiness: ReadonlySet<string> = collectEmptinessRelations(resource, condition),
  ): SQL {
    const entry = resolveField(condition.key);
    if (!entry) return sql`true`;
    if (condition.operator === "isNot" && entry.isManyPath) {
      // A to-many path is « has none of the values », not « has one row with another value ».
      const holdsValue = buildExistsCondition(
        database,
        config.schema,
        entry,
        buildScalarCondition(entry.column, { ...condition, operator: "isAnyOf" }),
        readsThroughExists(entry, emptiness) ? 0 : entry.firstManyIndex,
      );
      return sql`not ${holdsValue}`;
    }
    if (readsThroughExists(entry, emptiness)) {
      // The whole relation path, to-one or to-many, inside one EXISTS from the root.
      if (!isEmptinessOperator(condition.operator)) {
        return buildExistsCondition(
          database,
          config.schema,
          entry,
          buildScalarCondition(entry.column, condition),
          0,
        );
      }
      const holdsValue = buildExistsCondition(
        database,
        config.schema,
        entry,
        buildScalarCondition(entry.column, { ...condition, operator: "isNotEmpty" }),
        0,
      );
      return condition.operator === "isEmpty" ? sql`not ${holdsValue}` : holdsValue;
    }
    return buildExistsCondition(
      database,
      config.schema,
      entry,
      buildScalarCondition(entry.column, condition),
    );
  }

  function compileFilterNode(
    node: QueryFilterNode,
    emptiness: ReadonlySet<string> = collectEmptinessRelations(resource, node),
  ): SQL {
    if (node.type === "condition") return compileCondition(node, emptiness);
    if (node.children.length === 0) return sql`true`;

    const children = node.children.map((child) => compileFilterNode(child, emptiness));
    return node.combinator === "and"
      ? (and(...children) ?? sql`true`)
      : (or(...children) ?? sql`false`);
  }

  async function prepareSearch(request: QueryRequest) {
    if (!/[\p{L}\p{N}]{3}/u.test(request.search.value)) return;
    const prepared = searchPlans.get(request);
    if (prepared) return prepared;
    const pending = planSearch(request);
    searchPlans.set(request, pending);
    return pending;
  }

  /**
   * The searched fields that can match the term, each with its exact predicate when the term names
   * whole values (see `classifySearchField`). `undefined` when a field is unknown.
   */
  function searchTargets(search: QueryRequest["search"]) {
    const targets: Array<{ entry: FieldRegistryEntry; exact?: SQL }> = [];
    for (const field of search.fields) {
      const entry = resolveField(field);
      if (!entry) return undefined;
      const match = classifySearchField(entry, search.value);
      if (match.kind === "impossible") continue;
      targets.push({ entry, exact: match.kind === "exact" ? match.predicate : undefined });
    }
    return targets;
  }

  /** A search no searched field can match: the request matches no row at all. */
  function searchIsImpossible(request: QueryRequest) {
    const { search } = request;
    return (
      search.value.length > 0 && search.fields.length > 0 && searchTargets(search)?.length === 0
    );
  }

  /**
   * Whether every target can be its own union branch over an index: a trigram index for a
   * substring, a B-tree for an exact value. `trigram` is false while the indexes are unknown.
   */
  function indexableTargets(
    targets: Array<{ entry: FieldRegistryEntry; exact?: SQL }>,
    trigram: (column: PgColumn) => boolean,
  ) {
    return (
      targets.some(({ entry }) => entry.source === "root") &&
      new Set(targets.map(({ entry }) => entry.tableName)).size > 1 &&
      targets.every(
        ({ entry, exact }) =>
          !entry.isManyPath &&
          is(entry.column, PgColumn) &&
          (exact
            ? columnStartsIndex(config.schema[entry.tableName], entry.column)
            : isTextColumn(entry.column) && trigram(entry.column)),
      )
    );
  }

  async function planSearch(request: QueryRequest) {
    const { search } = request;
    const targets = searchTargets(search);
    if (!targets || !indexableTargets(targets, () => true)) return;
    const entries = targets.filter(({ exact }) => !exact).map(({ entry }) => entry);
    const tables = new Set(
      entries.map((entry) => config.schema[entry.tableName]).filter((table) => is(table, PgTable)),
    );
    await Promise.all(
      [...tables].map(async (table) => {
        const indexed = await probePostgresSearch(
          database,
          table,
          { observer, request },
          catalogKey,
        );
        for (const entry of entries) {
          const column = entry.column as PgColumn;
          if (config.schema[entry.tableName] === table && indexed.has(column.name))
            indexedSearchColumns.add(column);
        }
      }),
    );
    if (!compileIndexedSearch(request)) return;
    // PostgreSQL's estimate cannot tell a rare term from a common one (it assumes millions of
    // matches for both), so neither the planner nor its costs can pick the plan. `probeSearch`
    // counts the matches instead, and the page follows what it found.
    steeredSearches.add(request);
  }

  /**
   * Count the matches of a steered search through the trigram indexes, up to
   * `probeLimit`: 10,001 rows, or `countCap + 1` for a capped count above it. Every union branch selects distinct roots and stops at
   * that limit: a branch that reaches it already proves more matches than the limit, so stopping
   * it never changes the answer. Measured on 1M rows: 1 to 48 ms for any term, where the ordinary
   * plan takes 180 to 350 ms for a rare one. One probe per request, whatever reads it.
   */
  function probeSearch(request: QueryRequest): Promise<SearchProbe> {
    const known = probes.get(request);
    if (known) return known;
    const limit = probeLimit(request.pagination.count, countCap());
    const probeRequest = { ...request };
    branchLimits.set(probeRequest, limit);
    // Every branch selects distinct roots that pass the filters, and the union removes repeats:
    // the matches are counted straight from it, without reading the root table again.
    const union = buildIndexedSearchUnion(probeRequest)!;
    const statement = sql`select count(*) as "rowCount" from (${union} limit ${limit}) as "probe_matching_ids"`;
    const pending = Promise.resolve(
      observer.raw(
        "count",
        request,
        statement,
        (database as any).execute(statement, "objects") as PromiseLike<
          Array<{ rowCount: unknown }>
        >,
        observer.dry
          ? {
              dry: [{ rowCount: limit }],
              note: `counts the matches through the trigram indexes, up to ${limit.toLocaleString("en-US")}`,
              search: "probe",
            }
          : undefined,
      ),
    ).then(([total]: Array<{ rowCount: unknown }>) => {
      const found = Number(total?.rowCount ?? 0);
      return { found, truncated: found >= limit };
    });
    probes.set(request, pending);
    return pending;
  }

  function compileSearch(search: QueryRequest["search"], request?: QueryRequest) {
    if (search.value.length === 0) return undefined;
    if (request && indexedSearchRequests.has(request)) return compileIndexedSearch(request);
    const predicates: SQL[] = [];
    const related = new Map<string, { entry: FieldRegistryEntry; predicates: SQL[] }>();
    const targets = searchTargets(search);
    if (!targets) return sql`true`;
    // Every field was ruled out by its type: nothing matches. An empty field list still matches all.
    if (targets.length === 0 && search.fields.length > 0) return sql`false`;
    for (const { entry, exact } of targets) {
      const predicate = exact ?? buildSearchCondition(entry, search.value);
      const path = entry.relationPath.at(-1)?.path;
      if (path === undefined) predicates.push(predicate);
      else {
        const group = related.get(path);
        if (group) group.predicates.push(predicate);
        else related.set(path, { entry, predicates: [predicate] });
      }
    }
    for (const { entry, predicates: conditions } of related.values()) {
      predicates.push(buildExistsCondition(database, config.schema, entry, or(...conditions)!, 0));
    }
    return or(...predicates);
  }

  function buildSearchCondition(entry: FieldRegistryEntry, value: string) {
    return buildScalarCondition(entry.column, {
      type: "condition",
      key: entry.path,
      operator: "contains",
      value,
    });
  }

  function compileIndexedSearch(request: QueryRequest) {
    const union = buildIndexedSearchUnion(request);
    return union === undefined ? undefined : inArray(rootTable.id, sql`(${union})`);
  }

  /**
   * One branch per field that can match, each through its own index, joined by UNION: the roots
   * that match the search and pass the filters. Fields the term cannot match have no branch.
   */
  function buildIndexedSearchUnion(request: QueryRequest) {
    const { search } = request;
    const targets = searchTargets(search);
    const indexed =
      uniqueRootId &&
      targets !== undefined &&
      /[\p{L}\p{N}]{3}/u.test(search.value) &&
      indexableTargets(targets, (column) => indexedSearchColumns.has(column)) &&
      targets.every(({ entry }) => preservesRootCardinality(entry.outerJoinSteps));
    if (!indexed) return undefined;
    const filter = compileFilterNode(normalizeFilters(request.filters));
    const limit = branchLimits.get(request);
    const branches = targets.map(({ entry, exact }) => {
      const joins = buildOuterJoins(resource, {
        ...request,
        sorting: [],
        search: { ...search, fields: [entry!.path] },
      });
      // A filter through a relation whose key is not unique repeats a root: a limited branch
      // must count distinct roots, or copies of one root could fill its limit.
      const select =
        limit !== undefined && !preservesRootCardinality(joins)
          ? (database as any).selectDistinct({ id: rootTable.id })
          : (database as any).select({ id: rootTable.id });
      const query = joinRelationSteps(select.from(rootTable), config.schema, joins).where(
        and(
          filter,
          buildExistsCondition(
            database,
            config.schema,
            entry!,
            exact ?? buildSearchCondition(entry!, search.value),
            entry!.relationPath.length ? 0 : -1,
          ),
        ),
      );
      return sql`(${limit === undefined ? query : query.limit(limit)})`;
    });
    return sql.join(branches, sql` union `);
  }

  /**
   * Where a sort rule puts nulls, and whether `order by` must say it: only when the resource asks
   * for the opposite of PostgreSQL's default and the column can hold a null. A plain `order by`
   * keeps the existing indexes (`id desc`, `created_at desc`) serving the sort.
   */
  function sortNulls(rule: QueryRequest["sorting"][number], entry: FieldRegistryEntry) {
    const fallback = rule.dir === "asc" ? "last" : "first";
    const nullsConfig = resource.queryConfig.sort?.nulls as
      | { default?: "first" | "last"; fields: Partial<Record<string, "first" | "last">> }
      | undefined;
    const wanted = nullsConfig?.fields[rule.key] ?? nullsConfig?.default ?? fallback;
    const neverNull =
      entry.source === "root" &&
      !entry.virtual &&
      is(entry.column, PgColumn) &&
      entry.column.notNull;
    return { nulls: neverNull ? fallback : wanted, explicit: !neverNull && wanted !== fallback };
  }

  function compileOrderBy(
    sorting: QueryRequest["sorting"],
  ): Array<SQL | import("drizzle-orm/pg-core").PgColumn | SQL.Aliased<unknown>> {
    return sorting.flatMap((rule) => {
      const entry = resolveField(rule.key);
      if (!entry || !entry.sortable) return [];
      const direction = rule.dir === "desc" ? desc : asc;
      const order = direction(entry.column as any);
      const { nulls, explicit } = sortNulls(rule, entry);
      if (!explicit) return [order];
      return [nulls === "first" ? sql`${order} nulls first` : sql`${order} nulls last`];
    });
  }

  function buildWhereClause(request: QueryRequest) {
    const searchPredicate = compileSearch(request.search, request);
    const filterPredicate = compileFilterNode(normalizeFilters(request.filters));
    return and(searchPredicate, filterPredicate);
  }

  function applyOuterJoins(query: any, request: QueryRequest) {
    const joins = buildOuterJoins(resource, request);

    return joinRelationSteps(query, config.schema, joins);
  }

  function buildAggregatePlan(request: QueryRequest, extra: FieldRegistryRelationStep[] = []) {
    const required = new Map(
      [...buildOuterJoins(resource, { ...request, sorting: [] }), ...extra].map((step) => [
        step.path,
        step,
      ]),
    );
    // Sort-only joins are LEFT joins: they never restrict which rows match, so the count skips them.
    return {
      joins: [...required.values()],
      where: buildWhereClause(request),
    };
  }

  function preservesRootCardinality(joins: FieldRegistryRelationStep[]) {
    return (
      uniqueRootId &&
      joins.every((step) =>
        columnsAreUnique(config.schema[step.targetTableName], step.targetColumns),
      )
    );
  }

  function buildMatchingIdsSelect(request: QueryRequest) {
    const whereClause = buildWhereClause(request);

    let matchingIdsQuery: any = (database as any)
      .selectDistinct({
        id: rootTable.id,
      })
      .from(rootTable);

    matchingIdsQuery = applyOuterJoins(matchingIdsQuery, request).where(whereClause);
    return matchingIdsQuery;
  }

  // The rows a request matches, as one statement a caller can embed: no order, no page.
  // Sort-only joins are LEFT joins and never narrow the match, so they are left out.
  function buildIdsQuery(request: QueryRequest): QueryIdsSubquery {
    const plan = buildAggregatePlan(request);
    const select = preservesRootCardinality(plan.joins)
      ? (database as any).select({ id: rootTable.id })
      : (database as any).selectDistinct({ id: rootTable.id });
    const query = joinRelationSteps(select.from(rootTable), config.schema, plan.joins).where(
      plan.where,
    );
    // Only what embedding needs: the builder's `where`, joins, limits and live config would let
    // a caller replace the scope, so they stay out of reach. Fields are handed out as copies.
    const selectedFields = () => Object.freeze({ ...query.getSelectedFields() });
    return Object.freeze({
      _: Object.freeze({ selectedFields: selectedFields() }),
      getSQL: () => query.getSQL(),
      getSelectedFields: selectedFields,
      toSQL: () => query.toSQL(),
      as: (alias: string) => query.as(alias),
    }) as unknown as QueryIdsSubquery; // `_.result` is type information only
  }

  let lookupKeys: Set<string> | undefined;
  // An AND condition on one unique key bounds the entire result, including tenant scope.
  // Case-folded text, NULL equality and to-many joins do not have that property.
  function fitsUniqueLookup(node: QueryFilterNode, pageSize: number): boolean {
    if (node.type === "group")
      return (
        node.combinator === "and" &&
        node.children.some((child) => fitsUniqueLookup(child, pageSize))
      );
    if (node.operator !== "is" && node.operator !== "isAnyOf") return false;
    const field = resolveField(node.key);
    if (field?.source !== "root" || field.virtual || !is(field.column, PgColumn)) return false;
    const caseSensitive: ReadonlySet<string> = resource.queryConfig.filters.caseSensitive;
    if (isTextColumn(field.column) && !caseSensitive.has(node.key) && !exactConditions.has(node))
      return false;
    const values = Array.isArray(node.value) ? node.value : [node.value];
    return (
      values.length <= pageSize &&
      values.every(
        (value) =>
          typeof value === "string" ||
          typeof value === "number" ||
          typeof value === "boolean" ||
          typeof value === "bigint",
      ) &&
      columnsAreUnique(rootTable, [field.column])
    );
  }

  function startsLookupIndex(column: PgColumn) {
    lookupKeys ??= new Set([
      ...getUniqueKeys(rootTable).map((key) => key[0]!),
      ...getTableConfig(rootTable).indexes.flatMap(({ config: index }) => {
        const first = index.columns[0];
        return !index.where && index.method === "btree" && is(first, IndexedColumn)
          ? [first.name]
          : [];
      }),
    ]);
    return lookupKeys.has(column.name);
  }

  function buildCountQuery(request: QueryRequest, db: QueryEngineDb = database) {
    const countPlan = buildAggregatePlan(request);
    return preservesRootCardinality(countPlan.joins)
      ? joinRelationSteps(
          (db as any).select({ rowCount: sql<number>`count(*)` }).from(rootTable),
          config.schema,
          countPlan.joins,
        ).where(countPlan.where)
      : (db as any).select({ rowCount: sql<number>`count(*)` }).from(
          joinRelationSteps(
            (db as any).selectDistinct({ id: rootTable.id }).from(rootTable),
            config.schema,
            countPlan.joins,
          )
            .where(countPlan.where)
            .as("count_matching_ids"),
        );
  }

  /** What a dry run answers for an exact count: large, so the page behind it is not skipped. */
  const dryExactCount = 1_000_000_000;

  function countCap() {
    return resource.queryConfig.pagination.countCap;
  }

  /** Counts at most `cap + 1` matching rows: the extra row tells "exactly cap" from "more". */
  function buildCappedCountQuery(
    request: QueryRequest,
    db: QueryEngineDb = database,
    limit = countCap() + 1,
  ) {
    const countPlan = buildAggregatePlan(request);
    const matching = preservesRootCardinality(countPlan.joins)
      ? joinRelationSteps(
          (db as any).select({ one: sql<number>`1`.as("one") }).from(rootTable),
          config.schema,
          countPlan.joins,
        )
      : joinRelationSteps(
          (db as any).selectDistinct({ id: rootTable.id }).from(rootTable),
          config.schema,
          countPlan.joins,
        );
    return (db as any)
      .select({ rowCount: sql<number>`count(*)` })
      .from(matching.where(countPlan.where).limit(limit).as("capped_matching_ids"));
  }

  /**
   * PostgreSQL's row estimate for the request, or `undefined` when it is not trustworthy: filters
   * or search through relations or virtual fields, another database, or a failed EXPLAIN.
   */
  async function estimateMatchingRows(request: QueryRequest) {
    if (!isPostgresDatabase(database)) return undefined;
    const paths: string[] = [];
    collectConditionFieldsFromFilters(request.filters, paths);
    if (request.search.value.length > 0) paths.push(...request.search.fields);
    for (const path of paths) {
      const entry = resolveField(path);
      if (!entry || entry.source !== "root" || entry.virtual || entry.isManyPath) return undefined;
    }
    const plan = buildAggregatePlan(request);
    if (plan.joins.length > 0) return undefined;
    const query = (database as any).select({ id: rootTable.id }).from(rootTable).where(plan.where);
    return {
      statement: query.getSQL(),
      estimate: await estimatePostgresQuery(database, query.getSQL(), "Plan Rows", {
        observer,
        request,
      }),
    };
  }

  async function estimateRowCount(request: QueryRequest) {
    const { statement, estimate } = (await estimateMatchingRows(request)) ?? {};
    // The estimate is read from this statement's plan, so a dry run reports the statement itself.
    if (statement && estimate !== undefined && estimate > countCap()) {
      observer.record({
        stage: "count",
        statement,
        note: "the count is the planner's row estimate for this statement, nothing is counted",
      });
    }
    return estimate;
  }

  /** Resolve the request's count mode into the count a page reports. */
  async function resolveCount(request: QueryRequest): Promise<QueryPageCount> {
    const mode = request.pagination.count;
    if (mode === "none") return { count: "none", rowCount: null };
    await prepareSearch(request);
    // No searched field can hold the term: nothing to count.
    if (!observer.dry && searchIsImpossible(request)) {
      return mode === "exact"
        ? { count: "exact", rowCount: 0 }
        : { count: "capped", rowCount: 0, exact: true };
    }
    const cap = countCap();
    if (mode === "estimated") {
      const estimate = await estimateRowCount(request);
      // A small estimate is cheap to confirm, and the planner is least reliable there.
      if (estimate !== undefined && estimate > cap) {
        return { count: "estimated", rowCount: Math.round(estimate) };
      }
    }
    if (steeredSearches.has(request)) {
      const probe = await probeSearch(request);
      if (mode !== "exact") {
        return { count: "capped", rowCount: Math.min(probe.found, cap), exact: probe.found <= cap };
      }
      if (!probe.truncated) return { count: "exact", rowCount: probe.found };
      // Past the probe's limit the matches are common: counting them through a union of the
      // trigram indexes would read every one twice, so the exact count takes the ordinary plan.
    }
    if (mode === "exact") {
      const [total] = await observer.run(
        "count",
        request,
        buildCountQuery(request, database),
        observer.dry
          ? {
              dry: [{ rowCount: dryExactCount }],
              ...(steeredSearches.has(request)
                ? {
                    note: "runs only when the probe reaches its limit",
                    search: "ordinary" as const,
                  }
                : {}),
            }
          : undefined,
      );
      return { count: "exact", rowCount: Number(total?.rowCount ?? 0) };
    }
    const [total] = await observer.run(
      "count",
      request,
      buildCappedCountQuery(request, database),
      observer.dry ? { dry: [{ rowCount: cap }] } : undefined,
    );
    const found = Number(total?.rowCount ?? 0);
    return { count: "capped", rowCount: Math.min(found, cap), exact: found <= cap };
  }

  function buildCursorBoundary(request: QueryRequest, cursor: string) {
    const cursorValues = decodeCursor(cursor, String(resource.key), request.sorting);
    const fields = request.sorting.map(({ key }) => resolveField(key));
    const direction = request.sorting[0]?.dir;
    // A same-direction, non-null prefix can seek in one B-tree range. A LEFT JOIN
    // can introduce NULL even when the related column itself is declared NOT NULL.
    const prefix: PgColumn[] = [];
    for (const [index, field] of fields.entries()) {
      if (
        request.sorting[index]?.dir !== direction ||
        cursorValues[index] === null ||
        field?.source !== "root" ||
        field.virtual ||
        !is(field.column, PgColumn) ||
        !field.column.notNull ||
        field.column.columnType === "PgCustomColumn"
      )
        break;
      prefix.push(field.column);
    }
    let range: SQL | undefined;
    if (prefix.length && (prefix.length === fields.length || startsLookupIndex(prefix[0]!))) {
      const values = prefix.map((column, index) => sql.param(cursorValues[index], column));
      const left = sql`(${sql.join(prefix, sql`, `)})`;
      const right = sql`(${sql.join(values, sql`, `)})`;
      if (prefix.length === fields.length)
        return direction === "asc" ? sql`${left} > ${right}` : sql`${left} < ${right}`;
      // Keep ties on the prefix until the remaining sort keys decide which side they fall on.
      range = direction === "asc" ? sql`${left} >= ${right}` : sql`${left} <= ${right}`;
    }
    const branches = request.sorting.map((rule, index) => {
      const previousEqualities = request.sorting.slice(0, index).map((_, priorIndex) => {
        const column = fields[priorIndex]?.column;
        const value = cursorValues[priorIndex];
        return value === null ? isNull(column as any) : eq(column as any, value as any);
      });
      const field = fields[index];
      const column = field?.column;
      const value = cursorValues[index];
      const nulls = field ? sortNulls(rule, field).nulls : rule.dir === "asc" ? "last" : "first";
      // After a value: the rows past it, then the nulls when they sort last. After a null: the
      // values when nulls sort first, nothing when they sort last.
      const comparison =
        nulls === "last"
          ? value === null
            ? sql`false`
            : or(
                rule.dir === "asc"
                  ? gt(column as any, value as any)
                  : lt(column as any, value as any),
                isNull(column as any),
              )
          : value === null
            ? isNotNull(column as any)
            : rule.dir === "asc"
              ? gt(column as any, value as any)
              : lt(column as any, value as any);
      return and(...previousEqualities, comparison);
    });
    return and(range, or(...branches) ?? sql`false`);
  }

  async function executeIdsQuery({
    request,
    rowCount: knownRowCount,
    pageCount,
    countFrom,
    slots,
  }: {
    request: QueryRequest;
    rowCount?: number;
    pageCount?: QueryPageCount;
    /**
     * A count another statement is computing, such as the facets' grouping sets: the page overlaps
     * it. `undefined` from it means that statement carried no count, so the page resolves its own.
     */
    countFrom?: Promise<QueryPageCount | undefined>;
    /** The statement slots of the page this belongs to, so overlapping statements share a limit. */
    slots?: StatementSlots;
  }) {
    await prepareSearch(request);
    const pageSize = request.pagination.pageSize <= 0 ? 25 : request.pagination.pageSize;
    const sorting = compileOrderBy(request.sorting);
    const orderBy = sorting.length ? sorting : [asc(rootTable.id)];
    const direct = preservesRootCardinality(buildOuterJoins(resource, request));

    const firstPage =
      request.pagination.mode === "cursor"
        ? !request.pagination.cursor
        : request.pagination.pageIndex === 1;
    const mode = request.pagination.count;
    // An AND condition on a unique key bounds the result to at most one page: no page after it.
    const bounded =
      firstPage && direct && request.filters.some((node) => fitsUniqueLookup(node, pageSize));
    const inferCount =
      mode === "exact" && knownRowCount === undefined && pageCount === undefined && bounded;
    let count: QueryPageCount =
      pageCount ??
      (mode === "exact" && knownRowCount !== undefined
        ? { count: "exact", rowCount: knownRowCount }
        : { count: "none", rowCount: null });
    const countKnown = pageCount !== undefined || (mode === "exact" && knownRowCount !== undefined);
    const emptyPage = (found: QueryPageCount) => ({
      ids: [],
      pageInfo:
        request.pagination.mode === "cursor"
          ? { mode: "cursor" as const, pageSize, nextCursor: null, ...found }
          : {
              mode: "offset" as const,
              pageIndex: request.pagination.pageIndex,
              pageSize,
              hasNextPage: false,
              ...found,
            },
    });
    // No searched field can hold the term: nothing matches, and nothing runs.
    if (!observer.dry && searchIsImpossible(request)) {
      return emptyPage(
        countKnown || mode === "none"
          ? count
          : mode === "exact"
            ? { count: "exact", rowCount: 0 }
            : { count: "capped", rowCount: 0, exact: true },
      );
    }
    const steered = steeredSearches.has(request) && !inferCount;
    let pendingCount: Promise<QueryPageCount> | undefined;
    if (!countKnown && mode !== "none" && !inferCount) {
      const counting = () =>
        countFrom
          ? countFrom.then((found) => found ?? resolveCount(request))
          : resolveCount(request);
      // The count and the page do not depend on each other: they run at the same time, on two
      // connections. Not in a caller's transaction (one connection), nor in a dry run (statements
      // are captured in run order), nor for a steered search, whose probe decides the page plan.
      if (!steered && !observer.dry && !isCallerTransaction(database)) pendingCount = counting();
      else count = await counting();
    }
    if (isExactCount(count) && count.rowCount === 0) return emptyPage(count);

    const cursorSelection =
      request.pagination.mode === "cursor"
        ? Object.fromEntries(
            request.sorting.map((rule, index) => [
              `__cursor_${index}`,
              resolveField(rule.key)?.column,
            ]),
          )
        : {};

    const offset =
      request.pagination.mode === "offset"
        ? (Math.max(request.pagination.pageIndex, 1) - 1) * pageSize
        : 0;
    // Only a count that is exact tells whether a next page exists; every other page looks ahead,
    // and so does a page that runs before its count is known.
    const needsLookahead =
      !bounded &&
      (request.pagination.mode === "cursor" ||
        pendingCount !== undefined ||
        (!isExactCount(count) && !inferCount));
    // The search plan is read while the query is built, so each plan builds the query again.
    const fetchPage = async (db: QueryEngineDb, planned: QueryRequest) => {
      const whereClause = buildWhereClause(planned);
      let idsQuery: any;
      if (direct) {
        idsQuery = (db as any).select({ id: rootTable.id, ...cursorSelection }).from(rootTable);
      } else {
        const matchingIds = (db as any).$with("matching_ids").as(buildMatchingIdsSelect(planned));
        idsQuery = (db as any)
          .with(matchingIds)
          .select({ id: matchingIds.id, ...cursorSelection })
          .from(matchingIds)
          .innerJoin(rootTable, eq(rootTable.id, matchingIds.id));
      }
      idsQuery = applyOuterJoins(idsQuery, planned);
      const cursorPredicate =
        request.pagination.mode === "cursor" && request.pagination.cursor
          ? buildCursorBoundary(request, request.pagination.cursor)
          : undefined;
      idsQuery = idsQuery.where(and(direct ? whereClause : undefined, cursorPredicate));
      const pageQuery = idsQuery
        .orderBy(...orderBy)
        .limit(pageSize + (needsLookahead ? 1 : 0))
        .offset(offset);
      // `checkIndexes({ live: true })` reads the page query of a probe database instead of running it.
      const intercepted = pageQueryHooks.get(database)?.(pageQuery);
      return (await (intercepted ??
        observer.run("ids", request, pageQuery, observer.dry ? { dry: [] } : undefined))) as any[];
    };
    // Few matches: sort them all, found through the trigram indexes. Many: walk the sort index and
    // stop after one page. The probe was already run by the count, or runs here for a page without
    // one. Rows after a cursor are some of the matches, so "few" stays true for them.
    let queriedRows: any[];
    if (steered) {
      const probe = await probeSearch(request);
      const indexedRequest = { ...request };
      indexedSearchRequests.add(indexedRequest);
      if (observer.dry) {
        // A dry run cannot know what the probe finds. It captures both page plans, and `explain`
        // runs the one the probe selects.
        const from = observer.captured();
        await fetchPage(database, indexedRequest);
        const between = observer.captured();
        queriedRows = await fetchPage(database, request);
        const rows = indexedSearchPageRows.toLocaleString("en-US");
        observer.annotate(from, between, {
          search: "indexed",
          note: `runs when the probe finds at most ${rows} matches`,
        });
        observer.annotate(between, observer.captured(), {
          search: "ordinary",
          note: `runs when the probe finds more than ${rows} matches`,
        });
      } else if (probe.found === 0) {
        // Nothing matches: the page would read nothing, so it does not run.
        queriedRows = [];
      } else {
        queriedRows = await fetchPage(
          database,
          probe.found <= indexedSearchPageRows ? indexedRequest : request,
        );
      }
    } else if (pendingCount) {
      const page = slots
        ? slots.run(() => fetchPage(database, request))
        : fetchPage(database, request);
      // Both settle before the page returns: no statement of this request outlives it, so an
      // `onQuery` hook sees every statement before the response. A count of 0 drops the rows.
      const [counted, rows] = await Promise.allSettled([pendingCount, page]);
      if (counted.status === "rejected") throw counted.reason;
      if (rows.status === "rejected") throw rows.reason;
      count = counted.value;
      if (isExactCount(count) && count.rowCount === 0) return emptyPage(count);
      queriedRows = rows.value ?? [];
    } else {
      queriedRows = await fetchPage(database, request);
    }
    if (inferCount) count = { count: "exact", rowCount: queriedRows.length };
    const hasNextPage =
      request.pagination.mode === "offset" && isExactCount(count)
        ? offset + Math.min(queriedRows.length, pageSize) < (count.rowCount ?? 0)
        : queriedRows.length > pageSize;
    const pageRows = queriedRows.slice(0, pageSize);
    const countInfo = count;
    let pageInfo: QueryPageInfo;

    if (request.pagination.mode === "cursor") {
      const lastRow = pageRows.at(-1);
      pageInfo = {
        mode: "cursor",
        pageSize,
        nextCursor:
          hasNextPage && lastRow
            ? encodeCursor(
                String(resource.key),
                request.sorting,
                request.sorting.map((_, index) => lastRow[`__cursor_${index}`]),
              )
            : null,
        ...countInfo,
      };
    } else {
      pageInfo = {
        mode: "offset",
        pageIndex: request.pagination.pageIndex,
        pageSize,
        hasNextPage,
        ...countInfo,
      };
    }

    return {
      ids: pageRows.map((row: any) => row.id),
      pageInfo,
    };
  }

  async function executeRowsQuery({
    ids,
    request,
    relations = resource.relations as QueryRelationsSubset<TWith> | undefined,
    projection,
  }: {
    projection?: Projection;
    ids: unknown[];
    request?: QueryRequest;
    relations?: QueryRelationsSubset<TWith>;
  }) {
    const orderedIds = dedupeIds(ids);
    if (orderedIds.length === 0) return [];

    const rows = await observer.run<any[]>(
      "rows",
      request,
      (database.query as any)[resource.key].findMany({
        where: {
          id: {
            in: orderedIds,
          },
        },
        with: relations,
        ...projection?.config(database, true),
      }),
      observer.dry ? { dry: [] } : undefined,
    );

    const orderIndex = new Map(orderedIds.map((id: unknown, index: number) => [id, index]));
    rows.sort(
      (left: any, right: any) =>
        Number(orderIndex.get(left.id) ?? 0) - Number(orderIndex.get(right.id) ?? 0),
    );

    return projection ? rows.map((row: any) => projection.project(row)) : rows;
  }

  async function scanIds<TResult>(
    options: {
      request: QueryRequest;
      batchSize: number;
      count: "exact" | "none";
      signal?: AbortSignal;
    },
    consume: (batches: AsyncIterable<{ ids: unknown[]; totalRows?: number }>) => Promise<TResult>,
  ) {
    const { request } = options;
    await prepareSearch(request);
    if (!Number.isSafeInteger(options.batchSize) || options.batchSize < 1) {
      throw new Error("Scan batch size must be a positive safe integer");
    }
    const sortJoins = buildOuterJoins(resource, {
      ...request,
      filters: [],
      search: { value: "", fields: [] },
    });
    if (!preservesRootCardinality(sortJoins)) {
      throw new Error(
        "A PostgreSQL scan requires a unique root ID and unique sorting relation keys",
      );
    }
    const selection = {
      id: sql`${rootTable.id}`.as("resourceId"),
      ...(options.count === "exact" ? { totalRows: sql`count(*) over ()`.as("totalRows") } : {}),
    };
    const direct = preservesRootCardinality(buildOuterJoins(resource, request));
    const matching = (database as any)
      .$with("scan_matching_ids")
      .as(buildMatchingIdsSelect(request));
    const query = (
      direct
        ? applyOuterJoins((database as any).select(selection).from(rootTable), request).where(
            buildWhereClause(request),
          )
        : joinRelationSteps(
            (database as any)
              .with(matching)
              .select(selection)
              .from(matching)
              .innerJoin(rootTable, eq(rootTable.id, matching.id)),
            config.schema,
            sortJoins,
          )
    ).orderBy(...compileOrderBy(request.sorting));
    return scanPostgresCursor(
      {
        db: database,
        query: query.getSQL(),
        batchSize: options.batchSize,
        signal: options.signal,
        observing: { observer, request },
      },
      async (batches) => {
        async function* decode() {
          for await (const rows of batches) {
            yield {
              ids: rows.map((row) => rootTable.id.mapFromDriverValue(row.resourceId)),
              ...(options.count === "exact" ? { totalRows: Number(rows[0]?.totalRows ?? 0) } : {}),
            };
          }
        }
        const decoded = decode();
        try {
          return await consume(decoded);
        } finally {
          await decoded.return();
        }
      },
    );
  }

  /**
   * The plans a statement may run on for a steered search: the indexed one when the probe found at
   * most `indexedSearchPageRows` matches, else the ordinary one. A dry run cannot know what the
   * probe finds, so it builds both, and `explain` runs the one the probe selects.
   */
  async function withSearchPlan<TResult>(
    request: QueryRequest,
    planned: QueryRequest,
    run: (planned: QueryRequest) => Promise<TResult>,
  ): Promise<TResult> {
    if (!steeredSearches.has(request)) return run(planned);
    const probe = await probeSearch(request);
    const indexed = { ...planned };
    indexedSearchRequests.add(indexed);
    if (!observer.dry) return run(probe.found <= indexedSearchPageRows ? indexed : planned);
    const rows = indexedSearchPageRows.toLocaleString("en-US");
    const from = observer.captured();
    await run(indexed);
    const between = observer.captured();
    const result = await run(planned);
    observer.annotate(from, between, {
      search: "indexed",
      note: `runs when the probe finds at most ${rows} matches`,
    });
    observer.annotate(between, observer.captured(), {
      search: "ordinary",
      note: `runs when the probe finds more than ${rows} matches`,
    });
    return result;
  }

  async function executeSummaryQuery({
    request,
    summary,
    includeCount = false,
  }: {
    request: QueryRequest;
    summary: (fields: Record<string, any>) => Record<string, SQL | SQL.Aliased>;
    includeCount?: boolean;
  }) {
    const aggregateRequest = { ...request, sorting: [] };
    // The search plan is the request's own: its probe is shared with the page that follows.
    await prepareSearch(request);
    const selection = resolveSummarySelection(
      rootTable,
      config.models?.[resource.key],
      summary,
      database,
    );
    let countKey = "__resource_count";
    while (countKey in selection) countKey += "_";
    const selected = includeCount
      ? { ...selection, [countKey]: sql`count(*)`.mapWith(Number) }
      : selection;
    const joins = buildOuterJoins(resource, aggregateRequest);
    const direct = preservesRootCardinality(joins);
    // A steered search with few matches aggregates them through the trigram indexes, as the page
    // does. With none, the statement still runs: its aggregates keep their SQL types over 0 rows.
    const rows = await withSearchPlan(request, aggregateRequest, async (planned) => {
      const query = (database as any).select(selected).from(rootTable);
      return (await observer.run(
        "summary",
        request,
        direct
          ? joinRelationSteps(query, config.schema, joins).where(buildWhereClause(planned))
          : query.where(inArray(rootTable.id, buildMatchingIdsSelect(planned))),
        observer.dry
          ? {
              dry: [{ ...(includeCount ? { [countKey]: dryExactCount } : {}) }],
              carriesCount: includeCount,
            }
          : undefined,
      )) as Array<Record<string, unknown>>;
    });
    if (rows.length !== 1) throw new Error("Summary query must return exactly one aggregate row");
    const row = rows[0]!;
    const rowCount = includeCount ? (row[countKey] as number) : undefined;
    if (includeCount) delete row[countKey];
    return { summary: row, rowCount };
  }

  async function executeHydratedPage({
    request,
    relations,
    projection,
    rowCount,
  }: {
    projection?: Projection;
    rowCount?: number;
    request: QueryRequest;
    relations?: QueryRelationsSubset<TWith>;
  }) {
    const mode = request.pagination.count;
    const approximate = mode === "capped" || mode === "estimated";
    const facets = request.facets ?? [];
    // Split facets, the count and the page that run next to them share one limit.
    const slots = createStatementSlots(isCallerTransaction(database) ? 1 : maxSplitStatements);
    await prepareSearch(request);
    // The page does not wait for the facets: it overlaps them, and takes the count they carry
    // when it arrives. Not in a caller's transaction (one connection), in a dry run (captured in
    // run order), or for a steered search, whose probe decides every plan first.
    const overlap =
      facets.length > 0 &&
      !observer.dry &&
      !isCallerTransaction(database) &&
      !steeredSearches.has(request);
    type Aggregates = QueryFacetsResponse & { rowCount?: number; pageCount?: QueryPageCount };
    const carried = (found: Aggregates): QueryPageCount | undefined =>
      found.pageCount ??
      (mode === "exact" && found.rowCount !== undefined
        ? { count: "exact", rowCount: found.rowCount }
        : undefined);
    let pageCount: QueryPageCount | undefined;
    let aggregates: Aggregates | undefined;
    let page: Awaited<ReturnType<typeof executeIdsQuery>> | undefined;
    if (facets.length === 0) {
      aggregates = undefined;
    } else if (!approximate) {
      const aggregating = resolveAggregates({
        request,
        facets,
        knownRowCount: rowCount,
        includeCount: mode === "exact" && rowCount === undefined,
        slots,
      });
      if (overlap) {
        [aggregates, page] = await Promise.all([
          aggregating,
          executeIdsQuery({
            request,
            rowCount,
            countFrom: rowCount === undefined ? aggregating.then(carried) : undefined,
            slots,
          }),
        ]);
      } else {
        aggregates = await aggregating;
      }
    } else if (resource.queryConfig.facets.whenCapped === "skip") {
      // Facets are the expensive part, so the count decides first whether they run at all.
      pageCount = await resolveCount(request);
      if (isAboveCap(pageCount, countCap())) {
        aggregates = { facets: skippedFacets(facets) };
      } else if (overlap) {
        [aggregates, page] = await Promise.all([
          resolveAggregates({ request, facets, slots, pageCount }),
          executeIdsQuery({ request, pageCount, slots }),
        ]);
      } else {
        aggregates = await resolveAggregates({ request, facets, slots, pageCount });
      }
    } else {
      const counting = slots.run(() => resolveCount(request));
      if (overlap) {
        [pageCount, aggregates, page] = await Promise.all([
          counting,
          resolveAggregates({ request, facets, slots }),
          executeIdsQuery({ request, countFrom: counting, slots }),
        ]);
      } else {
        [pageCount, aggregates] = await Promise.all([
          counting,
          resolveAggregates({ request, facets, slots }),
        ]);
      }
    }
    const { ids, pageInfo } =
      page ??
      (await executeIdsQuery({
        request,
        rowCount: rowCount ?? aggregates?.rowCount,
        pageCount: pageCount ?? aggregates?.pageCount,
      }));
    const rows =
      ids.length === 0 ? [] : await executeRowsQuery({ ids, request, relations, projection });
    return { rows, pageInfo, ...(aggregates ? { facets: aggregates.facets } : {}) };
  }

  async function resolveAggregates({
    request,
    facets,
    knownRowCount,
    pageCount: knownCount,
    includeCount = false,
    slots = createStatementSlots(isCallerTransaction(database) ? 1 : maxSplitStatements),
  }: {
    request: QueryRequest;
    facets: QueryFacetRequest[];
    knownRowCount?: number;
    /** The page's count, when it was resolved before the facets. */
    pageCount?: QueryPageCount;
    includeCount?: boolean;
    slots?: StatementSlots;
  }): Promise<QueryFacetsResponse & { rowCount?: number; pageCount?: QueryPageCount }> {
    await prepareSearch(request);
    let rowCount: number | undefined;
    const results: QueryFacetsResponse["facets"] = [];
    const missing = new Map<number, number>();
    // What is already known about the matches decides which facets run, and on which plan.
    const impossible = !observer.dry && searchIsImpossible(request);
    const probe =
      steeredSearches.has(request) && !impossible ? await probeSearch(request) : undefined;
    const knownEmpty =
      !observer.dry &&
      (impossible ||
        knownRowCount === 0 ||
        (knownCount !== undefined && isExactCount(knownCount) && knownCount.rowCount === 0) ||
        probe?.found === 0);
    // A probe that found few matches bounds every facet that keeps the request's filters: those
    // facets read the matches through the trigram indexes, as the page does.
    const steer = probe !== undefined && (observer.dry || probe.found <= indexedSearchPageRows);
    if (knownEmpty && includeCount) {
      rowCount = 0;
      includeCount = false;
    } else if (probe && !observer.dry && steer && includeCount && !probe.truncated) {
      // The probe stopped before its limit: it counted every match already.
      rowCount = probe.found;
      includeCount = false;
    }
    const plans = facets.flatMap((facet, index) => {
      const mode = facet.mode ?? "exclude-self";
      const scopedRequest = applyFacetMode(request, { ...facet, mode });
      const entry = resolveField(facet.key);
      const limit = facet.limit && facet.limit > 0 ? facet.limit : undefined;
      const cursor =
        facet.cursor === null || facet.cursor === undefined ? undefined : Number(facet.cursor);
      const offset = cursor !== undefined && Number.isFinite(cursor) && cursor >= 0 ? cursor : 0;

      if (!entry) {
        results[index] = {
          key: facet.key,
          status: "ok",
          options: [],
          nextCursor: null,
          total: 0,
        };
        return [];
      }

      // An exclude-self facet whose key no condition of the request names keeps every filter:
      // it counts the same rows as the page.
      const keepsFilters = mode === "include-self" || !filtersReference(request.filters, facet.key);
      if (knownEmpty && (keepsFilters || impossible)) {
        // Nothing matches: every bucket would be empty, so nothing runs.
        results[index] = {
          key: facet.key,
          status: "ok",
          options: [],
          nextCursor: limit === undefined ? undefined : null,
          total: 0,
        };
        if (facet.missing) missing.set(index, 0);
        return [];
      }
      const variants: Array<"indexed" | "ordinary" | undefined> =
        steer && keepsFilters
          ? observer.dry
            ? ["indexed", "ordinary"]
            : ["indexed"]
          : [undefined];
      return variants.map((variant) => {
        const planned = variant === "indexed" ? { ...scopedRequest } : scopedRequest;
        if (variant === "indexed") indexedSearchRequests.add(planned);
        const { joins: steps, where } = buildAggregatePlan(planned, entry.relationPath);
        const unique = preservesRootCardinality(steps);
        return {
          facet,
          index,
          entry,
          limit,
          offset,
          scopedRequest: planned,
          variant,
          joins: steps,
          // Buckets count the rows that hold the faceted relation; `missing` counts the others.
          inner: new Set(entry.relationPath.map((step) => step.path)),
          unique,
          where,
          predicate:
            unique && is(entry.column, PgColumn) && !facet.search
              ? postgresDialect.sqlToQuery(where ?? sql`true`)
              : undefined,
        };
      });
    });
    type Plan = (typeof plans)[number];

    /** How a dry run labels a facet statement that the probe may or may not select. */
    function variantOptions(plan: Plan) {
      if (!observer.dry || plan.variant === undefined) return {};
      const rows = indexedSearchPageRows.toLocaleString("en-US");
      return {
        search: plan.variant,
        note:
          plan.variant === "indexed"
            ? `runs when the probe finds at most ${rows} matches`
            : `runs when the probe finds more than ${rows} matches`,
      };
    }

    function samePredicate(left: Plan, right: Plan) {
      return (
        left.predicate !== undefined &&
        right.predicate !== undefined &&
        left.variant === right.variant &&
        left.predicate.sql === right.predicate.sql &&
        left.predicate.params.length === right.predicate.params.length &&
        left.predicate.params.every((value, index) =>
          Object.is(value, right.predicate!.params[index]),
        )
      );
    }

    function formatResult(
      plan: Plan,
      rows: Array<{ value: unknown; count: unknown; total: unknown }>,
    ) {
      const total = Number(rows[0]?.total ?? 0);
      return {
        key: plan.facet.key,
        status: "ok" as const,
        options: rows
          .filter((row) => row.value !== null && row.value !== undefined)
          .map((row) => ({ value: row.value, count: Number(row.count ?? 0) })),
        nextCursor:
          plan.limit === undefined
            ? undefined
            : plan.offset + plan.limit < total
              ? String(plan.offset + plan.limit)
              : null,
        total,
      };
    }

    // Row estimates, by the predicate they estimate: facets that keep the request's filters share
    // the estimate that decided the split.
    const rowEstimates = new Map<string, Promise<number | undefined>>();
    function estimateRows(target: QueryRequest): Promise<number | undefined> {
      if (target.filters.length === 0 && target.search.value.length === 0)
        return estimatePostgresTableRows(database, rootTable, { observer, request }, catalogKey);
      let key: string | undefined;
      try {
        const query = postgresDialect.sqlToQuery(buildWhereClause(target) ?? sql`true`);
        key = `${query.sql}\u0000${JSON.stringify(query.params)}`;
      } catch {
        key = undefined;
      }
      const known = key === undefined ? undefined : rowEstimates.get(key);
      if (known) return known;
      const pending = estimateMatchingRows(target).then((found) => found?.estimate);
      if (key !== undefined) rowEstimates.set(key, pending);
      return pending;
    }

    /** Distinct values of a root column: `pg_stats.n_distinct`, scaled when it is a fraction. */
    async function estimateDistinct(column: PgColumn) {
      const stats = await estimatePostgresColumnStats(
        database,
        rootTable,
        { observer, request },
        catalogKey,
      );
      const found = stats.get(column.name);
      if (!found) return undefined;
      if (found.distinct > 0) return found.distinct;
      const table = await estimatePostgresTableRows(
        database,
        rootTable,
        { observer, request },
        catalogKey,
      );
      return table === undefined ? undefined : -found.distinct * table;
    }

    /** Whether every filter and searched field of a request is a column of the root row. */
    function readsRootOnly(target: QueryRequest) {
      const paths: string[] = [];
      collectConditionFieldsFromFilters(target.filters, paths);
      if (target.search.value.length > 0) paths.push(...target.search.fields);
      return paths.every((path) => {
        const field = resolveField(path);
        return field !== undefined && field.source === "root" && !field.isManyPath;
      });
    }

    /**
     * Where a facet's buckets are counted from. A to-one relation facet over many rows with few
     * distinct keys first counts the rows per key on the root table alone, `facet_weights`, with
     * the request's root filters, and joins the relation to those weights only: a few hundred
     * joined rows instead of every matching row. Facets that share the key and filters share it.
     */
    const sources = new Map<Plan, ReturnType<typeof buildFacetSource>>();
    function facetSource(plan: Plan) {
      let source = sources.get(plan);
      if (!source) sources.set(plan, (source = buildFacetSource(plan)));
      return source;
    }
    async function buildFacetSource(plan: Plan) {
      const ordinary = {
        count: plan.unique ? sql<number>`count(*)` : sql<number>`count(distinct ${rootTable.id})`,
        from: (query: any, inner: ReadonlySet<string>) =>
          joinRelationSteps(query.from(rootTable), config.schema, plan.joins, inner),
        where: plan.where,
        weighted: false,
      };
      const { entry } = plan;
      const [head, ...tail] = entry.relationPath;
      if (
        !isPostgresDatabase(database) ||
        !head ||
        !plan.unique ||
        entry.isManyPath ||
        !is(entry.column, PgColumn) ||
        entry.virtual ||
        plan.facet.search ||
        plan.variant !== undefined ||
        head.sourceColumns.length !== 1 ||
        head.targetColumns.length !== 1 ||
        // A filter through a relation would need its join inside the weights.
        !readsRootOnly(plan.scopedRequest)
      )
        return ordinary;
      const key = head.sourceColumns[0];
      const target = head.targetColumns[0];
      if (!is(key, PgColumn) || !is(target, PgColumn)) return ordinary;
      if (
        entry.relationPath.some(
          (step) =>
            getTableName(config.schema[step.targetTableName] as PgTable) === "facet_weights",
        )
      )
        return ordinary;
      const rows = knownRowCount ?? (await estimateRows(plan.scopedRequest));
      if (rows === undefined || rows < 8_192) return ordinary;
      const groups = await estimateDistinct(key);
      if (groups === undefined || groups <= 0 || groups * 8 > rows) return ordinary;
      const weights = (database as any)
        .select({
          key: sql`${key}`.as("facet_key"),
          weight: sql`count(*)`.as("weight"),
        })
        .from(rootTable)
        .where(plan.where)
        .groupBy(key)
        .as("facet_weights");
      return {
        count: sql<number>`sum(${weights.weight})`,
        from: (query: any, inner: ReadonlySet<string>) =>
          joinRelationSteps(
            query
              .from(weights)
              .innerJoin(config.schema[head.targetTableName], eq(weights.key, target)),
            config.schema,
            tail,
            inner,
          ),
        // The filters are inside the weights: the outer statement reads no root column.
        where: undefined,
        weighted: true,
      };
    }

    async function resolveSingle(plan: Plan, db: QueryEngineDb) {
      const { entry, index, limit, offset, facet } = plan;
      const column = is(entry.column, PgColumn);
      const source = await facetSource(plan);
      const bucketsQuery = source
        .from(
          (db as any).select({
            value: column ? entry.column : (entry.column as SQL).as("value"),
            count: source.count.as("count"),
          }),
          plan.inner,
        )
        .where(and(source.where, buildFacetValuePredicate(entry.column, facet.search)))
        .groupBy(column ? (entry.column as any) : sql`1`);
      const facetBuckets = (db as any).$with(`facet_buckets_${index}`).as(bucketsQuery);
      let facetQuery: any = (db as any)
        .with(facetBuckets)
        .select({
          value: facetBuckets.value,
          count: facetBuckets.count,
          total: sql<number>`count(*) over ()`.as("total"),
        })
        .from(facetBuckets)
        .orderBy(desc(facetBuckets.count), asc(facetBuckets.value));

      if (limit !== undefined) {
        facetQuery = facetQuery.limit(limit);
        if (offset > 0) {
          facetQuery = facetQuery.offset(offset);
        }
      }

      results[index] = formatResult(
        plan,
        await observer.run(
          "facets",
          request,
          facetQuery,
          observer.dry
            ? { dry: [], facets: [String(facet.key)], ...variantOptions(plan) }
            : undefined,
        ),
      );
    }

    async function resolveGroupingSets(group: Plan[], db: QueryEngineDb, count = false) {
      const first = group[0]!;
      const columns = group.map(({ entry }) => entry.column as PgColumn);
      const selections = Object.fromEntries(
        columns.map((column, index) => [
          `value_${index}`,
          sql`${column}`.mapWith(column).as(`value_${index}`),
        ]),
      );
      const source = await facetSource(first);
      const aggregate = source
        .from(
          (db as any).select({
            ...selections,
            mask: sql<number>`grouping(${sql.join(columns, sql`, `)})`.as("mask"),
            count: source.count.as("count"),
          }),
          new Set(group.flatMap((plan) => [...plan.inner])),
        )
        .where(source.where)
        .groupBy(
          sql`grouping sets (${sql.join(
            [...columns.map((column) => sql`(${column})`), ...(count ? [sql`() `] : [])],
            sql`, `,
          )})`,
        );
      const buckets = (db as any).$with(`facet_groups_${first.index}`).as(aggregate);
      const values = Object.fromEntries(
        columns.map((_, index) => [`value_${index}`, buckets[`value_${index}`]]),
      );
      const ordering = sql.join(
        [desc(buckets.count), ...Object.values(values).map((value) => asc(value as SQL))],
        sql`, `,
      );
      const ranked = (db as any).$with(`facet_ranked_${first.index}`).as(
        (db as any)
          .select({
            ...values,
            mask: buckets.mask,
            count: buckets.count,
            total: sql<number>`count(*) over (partition by ${buckets.mask})`.as("total"),
            position:
              sql<number>`row_number() over (partition by ${buckets.mask} order by ${ordering})`.as(
                "position",
              ),
          })
          .from(buckets),
      );
      const masks = group.map(
        (_, index) => 2 ** group.length - 1 - 2 ** (group.length - index - 1),
      );
      const rowsQuery = (db as any)
        .with(buckets, ranked)
        .select()
        .from(ranked)
        .where(
          or(
            count ? eq(ranked.mask, 2 ** group.length - 1) : undefined,
            ...group.map((plan, index) =>
              and(
                eq(ranked.mask, masks[index]),
                plan.limit === undefined
                  ? undefined
                  : and(
                      gt(ranked.position, plan.offset),
                      sql`${ranked.position} <= ${plan.offset + plan.limit}`,
                    ),
              ),
            ),
          ),
        )
        .orderBy(asc(ranked.mask), asc(ranked.position));
      const rows = await observer.run(
        "facets",
        request,
        rowsQuery,
        observer.dry
          ? {
              // A dry run answers the exact count the grouping sets would carry, so the page is not skipped.
              dry: count ? [{ mask: 2 ** group.length - 1, count: dryExactCount }] : [],
              facets: group.map(({ facet }) => String(facet.key)),
              groupingSets: true,
              carriesCount: count,
              ...variantOptions(first),
            }
          : undefined,
      );
      if (count) {
        rowCount = Number(
          rows.find((row: any) => Number(row.mask) === 2 ** group.length - 1)?.count ?? 0,
        );
      }
      for (const [index, plan] of group.entries()) {
        results[plan.index] = formatResult(
          plan,
          rows
            .filter((row: any) => Number(row.mask) === masks[index])
            .map((row: any) => ({
              value: row[`value_${index}`],
              count: row.count,
              total: row.total,
            })),
        );
      }
    }

    /**
     * Facets on a few low-cardinality root columns, in one statement and one scan: `facet_base`
     * groups the matching rows by every column at once, an ordinary GROUP BY that PostgreSQL runs
     * with parallel workers, and each facet then sums that small result (at most
     * `maxSinglePassGroups` rows) by its own column. GROUPING SETS straight over the table would
     * run on one CPU, and a statement per facet would read the table once per facet.
     */
    async function resolveSinglePass(group: Plan[], db: QueryEngineDb) {
      const first = group[0]!;
      const valueSlots = group.map((_, index) => sql.identifier(`value_${index}`));
      const facetIds = group.map((_, index) => sql.raw(String(index)));
      const base = sql`select ${sql.join(
        group.map(({ entry }, index) => sql`${entry.column} as ${valueSlots[index]}`),
        sql`, `,
      )}, count(*) as "cnt" from ${rootTable}${first.where ? sql` where ${first.where}` : sql``} group by ${sql.join(
        group.map((_, index) => sql.raw(String(index + 1))),
        sql`, `,
      )}`;
      const grouped = sql`select "facet_id"."facet", ${sql.join(
        group.map(
          (_, index) =>
            sql`case when "facet_id"."facet" = ${facetIds[index]} then "facet_base".${valueSlots[index]} end as ${valueSlots[index]}`,
        ),
        sql`, `,
      )}, sum("facet_base"."cnt") as "count" from "facet_base" cross join (values ${sql.join(
        facetIds.map((id) => sql`(${id})`),
        sql`, `,
      )}) as "facet_id"("facet") group by ${sql.join(
        group.map((_, index) => sql.raw(String(index + 1))),
        sql`, `,
      )}, ${sql.raw(String(group.length + 1))}`;
      const ranked = sql`select *, count(*) over (partition by "facet") as "total", row_number() over (partition by "facet" order by "count" desc, ${sql.join(
        valueSlots.map((slot) => sql`${slot} asc`),
        sql`, `,
      )}) as "position" from "facet_groups"`;
      const wanted = sql.join(
        group.map((plan, index) =>
          plan.limit === undefined
            ? sql`("facet" = ${facetIds[index]})`
            : sql`("facet" = ${facetIds[index]} and "position" > ${plan.offset} and "position" <= ${plan.offset + plan.limit})`,
        ),
        sql` or `,
      );
      const statement = sql`with "facet_base" as materialized (${base}), "facet_groups" as (${grouped}), "facet_ranked" as (${ranked}) select * from "facet_ranked" where ${wanted} order by "facet", "position"`;
      const rows = (await observer.raw(
        "facets",
        request,
        statement,
        (db as any).execute(statement, "objects") as PromiseLike<Array<Record<string, unknown>>>,
        observer.dry
          ? {
              dry: [],
              facets: group.map(({ facet }) => String(facet.key)),
              note: "one scan groups the rows by every facet's column, then each facet sums those groups",
            }
          : undefined,
      )) as Array<Record<string, unknown>>;
      for (const [index, plan] of group.entries()) {
        const column = plan.entry.column as PgColumn;
        results[plan.index] = formatResult(
          plan,
          rows
            .filter((row) => Number(row.facet) === index)
            .map((row) => {
              const value = row[`value_${index}`];
              return {
                value:
                  value === null || value === undefined ? value : column.mapFromDriverValue(value),
                count: row.count,
                total: row.total,
              };
            }),
        );
      }
    }

    let groups: Plan[][] = [];
    for (const plan of plans) {
      const group =
        plan.predicate &&
        groups.find((candidate) => {
          const first = candidate[0]!;
          return (
            candidate.length < 30 &&
            samePredicate(first, plan) &&
            first.joins.length === plan.joins.length &&
            first.joins.every((step) => plan.joins.some((other) => step.path === other.path)) &&
            // A shared statement inner-joins every member's relation, which would drop the rows
            // that have no such relation from a facet that does not need it.
            first.inner.size === plan.inner.size &&
            [...first.inner].every((path) => plan.inner.has(path)) &&
            candidate.every(({ entry }) => entry.column !== plan.entry.column)
          );
        });
      if (group) group.push(plan);
      else groups.push([plan]);
    }
    const countPlan = includeCount ? buildAggregatePlan(request) : undefined;
    const countPredicate = countPlan
      ? postgresDialect.sqlToQuery(countPlan.where ?? sql`true`)
      : undefined;
    let countGroup =
      countPredicate &&
      groups.find(
        ([first]) =>
          first?.predicate &&
          first.variant === undefined &&
          first.inner.size === 0 &&
          first.predicate.sql === countPredicate.sql &&
          first.predicate.params.length === countPredicate.params.length &&
          first.predicate.params.every((value, index) =>
            Object.is(value, countPredicate.params[index]),
          ) &&
          first.joins.length === countPlan!.joins.length &&
          first.joins.every((step) => countPlan!.joins.some((other) => step.path === other.path)),
      );
    const { splitAbove } = resource.queryConfig.facets;
    // Statements that share GROUPING SETS run on one CPU. On a big table every facet gets its own
    // statement instead: it can use parallel workers, and the statements overlap.
    async function splitsFacets() {
      if (!isPostgresDatabase(database) || splitAbove === Infinity) return false;
      if (splitAbove <= 0) return true;
      const table = await estimatePostgresTableRows(
        database,
        rootTable,
        { observer, request },
        catalogKey,
      );
      if (table === undefined || table <= splitAbove) return false;
      // A request that narrows the table makes the statements read the matching rows only.
      if (request.filters.length === 0 && request.search.value.length === 0) return true;
      const estimate = await estimateRows(request);
      return (estimate ?? table) > splitAbove;
    }
    const sharing = groups.some((group) => group.length > 1) || countGroup !== undefined;
    const split = sharing && (await splitsFacets());
    let pageCount: QueryPageCount | undefined;
    let singlePass: Plan[][] = [];
    if (split) {
      groups = plans.map((plan) => [plan]);
      countGroup = undefined;
      // `splitAbove: 0` asks for a statement per facet. Above a threshold the engine chose to
      // split, and two shapes still read the table once for several facets, in parallel.
      if (splitAbove > 0) [groups, singlePass] = await regroupSplit(plans);
    }

    /**
     * After a split: root facets with few distinct values share one single-pass statement, and
     * relation facets weighted by the same key share one GROUPING SETS statement over
     * `facet_weights` (a few rows per key). Every other facet keeps its own statement.
     */
    async function regroupSplit(all: Plan[]): Promise<[Plan[][], Plan[][]]> {
      const rest: Plan[][] = [];
      const passes: Plan[][] = [];
      const root = all.filter(
        (plan) =>
          plan.predicate !== undefined &&
          plan.variant === undefined &&
          plan.entry.source === "root" &&
          !plan.entry.virtual &&
          is(plan.entry.column, PgColumn) &&
          !isArrayColumn(plan.entry.column) &&
          plan.joins.length === 0 &&
          plan.inner.size === 0,
      );
      const claimed = new Set<Plan>();
      for (const plan of root) {
        if (claimed.has(plan)) continue;
        const candidates = root.filter(
          (other) => !claimed.has(other) && (other === plan || samePredicate(plan, other)),
        );
        if (candidates.length < 2) continue;
        const columns = [...new Set(candidates.map(({ entry }) => entry.column as PgColumn))];
        let groupsBound = 1;
        for (const column of columns) {
          const stats = (
            await estimatePostgresColumnStats(
              database,
              rootTable,
              { observer, request },
              catalogKey,
            )
          ).get(column.name);
          // A negative n_distinct grows with the table: not a short list of values.
          if (!stats || stats.distinct <= 0) {
            groupsBound = Infinity;
            break;
          }
          groupsBound *= Math.ceil(stats.distinct) + (stats.nullFraction > 0 ? 1 : 0);
        }
        if (groupsBound > maxSinglePassGroups) continue;
        for (const candidate of candidates) claimed.add(candidate);
        passes.push(candidates);
      }
      const weighted: Plan[][] = [];
      for (const plan of all) {
        if (claimed.has(plan)) continue;
        const head = plan.entry.relationPath[0];
        const source = head && plan.predicate ? await facetSource(plan) : undefined;
        if (!source?.weighted) {
          rest.push([plan]);
          continue;
        }
        const group = weighted.find((candidate) => {
          const first = candidate[0]!;
          return (
            candidate.length < 30 &&
            first.entry.relationPath[0]!.path === head!.path &&
            samePredicate(first, plan) &&
            first.joins.length === plan.joins.length &&
            first.joins.every((step) => plan.joins.some((other) => step.path === other.path)) &&
            first.inner.size === plan.inner.size &&
            [...first.inner].every((path) => plan.inner.has(path)) &&
            candidate.every(({ entry }) => entry.column !== plan.entry.column)
          );
        });
        if (group) group.push(plan);
        else weighted.push([plan]);
      }
      return [[...rest, ...weighted], passes];
    }

    /** `missing`: one count of the facet's own scope with the field empty, as `isEmpty` reads it. */
    async function resolveMissing(plan: Plan, db: QueryEngineDb) {
      const { entry } = plan;
      if (
        entry.source === "root" &&
        !entry.virtual &&
        is(entry.column, PgColumn) &&
        entry.column.notNull &&
        !isArrayColumn(entry.column) &&
        !isTextColumn(entry.column)
      )
        return 0;
      const scoped = applyFacetMode(request, {
        ...plan.facet,
        mode: plan.facet.mode ?? "exclude-self",
      });
      const empty: QueryRequest = {
        ...scoped,
        filters: [
          ...scoped.filters,
          { type: "condition", key: plan.facet.key, operator: "isEmpty", value: null },
        ],
      };
      if (plan.variant === "indexed") indexedSearchRequests.add(empty);
      const [row] = await observer.run(
        "facets",
        request,
        applyOuterJoins(
          (db as any).select({ count: sql<number>`count(*)` }).from(rootTable),
          empty,
        ).where(buildWhereClause(empty)),
        observer.dry
          ? {
              dry: [{ count: 0 }],
              facets: [String(plan.facet.key)],
              note: `rows where ${String(plan.facet.key)} is empty`,
              ...(plan.variant === undefined ? {} : { search: plan.variant }),
            }
          : undefined,
      );
      return Number(row?.count ?? 0);
    }

    const tasks: Array<() => Promise<void>> = [
      // Without a grouping statement to carry it, the exact count is a statement of its own.
      ...(split && includeCount
        ? [
            async () => {
              pageCount = await resolveCount(request);
            },
          ]
        : []),
      ...groups.map((group) => async () => {
        await (group === countGroup
          ? resolveGroupingSets(group, database, true)
          : group.length === 1
            ? resolveSingle(group[0]!, database)
            : resolveGroupingSets(group, database));
      }),
      ...singlePass.map((group) => async () => {
        await resolveSinglePass(group, database);
      }),
      ...plans
        .filter((plan) => plan.facet.missing)
        .map((plan) => async () => {
          missing.set(plan.index, await resolveMissing(plan, database));
        }),
    ];
    if (observer.dry) {
      // A dry run captures the statements in the order the tasks list them.
      for (const task of tasks) await task();
    } else if (split) {
      // A transaction of the caller has one connection: its statements follow each other.
      await Promise.all(tasks.map((task) => slots.run(task)));
    } else {
      await Promise.all(tasks.map((task) => task()));
    }
    for (const [index, value] of missing) {
      if (results[index]) results[index] = { ...results[index]!, missing: value };
    }

    return {
      facets: results,
      rowCount,
      ...(pageCount ? { pageCount } : {}),
    };
  }

  async function resolveFacets(args: { request: QueryRequest; facets: QueryFacetRequest[] }) {
    const { facets } = await resolveAggregates(args);
    return { facets };
  }

  const utils = {
    normalizeString,
    compileCondition,
    compileFilterNode,
    normalizeFilters,
    compileSearch,
    compileOrderBy,
    buildWhereClause,
    executeSummaryQuery,
    executeIdsQuery,
    buildIdsQuery,
    scanIds,
    executeRowsQuery,
    executeHydratedPage,
    resolveFacets,
    resolveField,
  } satisfies QueryResourceUtils<TRow, TWith>;

  if (cacheable) {
    let byDatabase = utilsCache.get(resource);
    if (!byDatabase) utilsCache.set(resource, (byDatabase = new WeakMap()));
    byDatabase.set(database, { utils, onQuery: config.onQuery });
  }
  return utils;
}

/** Whether a filter node came from the resource's scope rather than from the request. */
export function isScopeFilterNode(node: object) {
  return scopeFilterNodes.has(node as QueryFilterNode);
}

export { mergeScopeFilters };
