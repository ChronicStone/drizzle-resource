import type { CheckIndexesOptions, IndexFinding } from "./index-check.js";
import type { ExplainReport } from "./explain.js";
import type { QueryObserver } from "./observe.js";
import type { Projection, RuntimeModel, VirtualField } from "./models.js";
import type { PgColumn } from "drizzle-orm/pg-core";
import type { ColumnsSelection, SQL, SQLWrapper } from "drizzle-orm";
import type { SubqueryWithSelection } from "drizzle-orm/pg-core";

export type GenericObject = Record<string, unknown>;

/**
 * Free-text search input accepted by a {@link QueryRequest}.
 */
export interface QuerySearchRequest<TField extends string = string> {
  /**
   * Raw user-entered search text.
   *
   * An empty string disables search compilation entirely.
   */
  value: string;
  /**
   * Field paths to search against.
   *
   * When empty at runtime, the resource-level `query.search.defaults` list is applied.
   */
  fields: TField[];
}

/**
 * Search input accepted before normalization: a bare string searches the resource's default
 * search fields, as `{ value, fields: [] }` does.
 */
export type QuerySearchInput<TField extends string = string> =
  | string
  | {
      value: string;
      /** Omitted or empty: the resource-level `query.search.defaults` list is applied. */
      fields?: TField[];
    };

export interface QuerySortDescriptor<TField extends string = string> {
  /**
   * Field path to sort by.
   */
  key: TField;
  /**
   * Sort direction.
   */
  dir: "asc" | "desc";
}

export type QuerySorting<TField extends string = string> = QuerySortDescriptor<TField>[];

export type QueryFilterOperator =
  | "contains"
  | "is"
  | "isAnyOf"
  | "isNot"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "between"
  | "before"
  | "after"
  /** No value: null, `''` on text, an empty array, or no related row on a relation path. */
  | "isEmpty"
  | "isNotEmpty";

/**
 * A single filter condition applied to one field path.
 */
export interface QueryFilterCondition<TField extends string = string> {
  type: "condition";
  /**
   * Field path resolved from the resource field registry.
   *
   * Examples: `"fullName"`, `"department.company.name"`, `"employeeSkills.skill.label"`.
   */
  key: TField;
  /**
   * Comparison operator compiled to SQL by the built-in Drizzle compiler.
   */
  operator: QueryFilterOperator;
  /**
   * Operator payload.
   *
   * Examples:
   * - `contains`: `"ada"`
   * - `isAnyOf`: `["active", "pending"]`
   * - `between`: `{ from: 10, to: 20 }`
   */
  value: unknown;
}

/**
 * A logical filter group combining child nodes with `and` or `or`.
 */
export interface QueryFilterGroup<TField extends string = string> {
  type: "group";
  /**
   * Boolean combinator used to merge all `children`.
   */
  combinator: "and" | "or";
  /**
   * Child conditions or nested groups.
   */
  children: QueryFilterNode<TField>[];
}

export type QueryFilterNode<TField extends string = string> =
  | QueryFilterGroup<TField>
  | QueryFilterCondition<TField>;

export type QueryFilterInput<TField extends string = string> =
  | QueryFilterNode<TField>
  | QueryFilterNode<TField>[]
  | null
  | undefined;

export type QueryFilters<TField extends string = string> = QueryFilterNode<TField>[];

/** `checkIndexes()` reads the schema and returns findings; `checkIndexes({ live: true })` also asks PostgreSQL. */
export interface CheckIndexes {
  (options?: CheckIndexesOptions & { live?: false }): IndexFinding[];
  (options: CheckIndexesOptions & { live: true }): Promise<IndexFinding[]>;
  (options: CheckIndexesOptions): IndexFinding[] | Promise<IndexFinding[]>;
}

/**
 * How the filtered row count is computed.
 *
 * - `none`: no count; offset pages use a one-row lookahead for `hasNextPage`.
 * - `exact`: counts every matching row.
 * - `capped`: counts at most the resource's `pagination.countCap` rows (10,000 by default).
 * - `estimated`: reads PostgreSQL's row estimate, and falls back to `capped` when the estimate is
 *   unreliable (filters or search through relations, small results, other databases).
 */
export type QueryCountMode = "none" | "exact" | "capped" | "estimated";

/** Count modes a scan reports: an exact total or none. */
export type QueryScanCountMode = "none" | "exact";

export interface QueryOffsetPagination {
  mode: "offset";
  /** One-based page number. */
  pageIndex: number;
  /** Number of rows requested per page. */
  pageSize: number;
  /** Whether the filtered row count should be computed. */
  count: QueryCountMode;
}

export interface QueryCursorPagination {
  mode: "cursor";
  /** Opaque cursor returned by the previous page, or `null` for the first page. */
  cursor: string | null;
  /** Number of rows requested per page. */
  pageSize: number;
  /** Whether the filtered row count should be computed. */
  count: QueryCountMode;
}

export type QueryPagination = QueryOffsetPagination | QueryCursorPagination;

/**
 * Transport input accepted before pagination defaults are normalized. Every key is optional:
 * omitted values come from the resource's `query.defaults.pagination`, then the engine's
 * `defaults.pagination`. Without `mode`, a `cursor` key selects cursor pagination, a `pageIndex`
 * key offset pagination, and otherwise the default mode applies.
 */
export type QueryPaginationInput =
  | {
      mode?: "offset";
      /** One-based page number. */
      pageIndex?: number;
      pageSize?: number;
      count?: QueryCountMode;
    }
  | {
      mode?: "cursor";
      /** Opaque cursor returned by the previous page, or `null` for the first page. */
      cursor?: string | null;
      pageSize?: number;
      count?: QueryCountMode;
    };

/**
 * The count a page actually carries. `count` is what was used, which can differ from what was
 * requested: the resource's `pagination.maxCount` lowers a more expensive request, and `estimated`
 * may fall back to `capped`. `none` means no count was asked for.
 */
export type QueryPageCount =
  | { count: "none"; rowCount: null }
  | { count: "exact"; rowCount: number }
  | {
      count: "capped";
      /** At most `pagination.countCap`. */
      rowCount: number;
      /** `false` when the cap was hit: more rows match than `rowCount` (show "10,000+"). */
      exact: boolean;
    }
  | { count: "estimated"; rowCount: number };

export type QueryOffsetPageInfo = {
  mode: "offset";
  pageIndex: number;
  pageSize: number;
  hasNextPage: boolean;
} & QueryPageCount;

export type QueryCursorPageInfo = {
  mode: "cursor";
  pageSize: number;
  nextCursor: string | null;
} & QueryPageCount;

export type QueryPageInfo = QueryOffsetPageInfo | QueryCursorPageInfo;

/**
 * Normalized request consumed by all resource query methods.
 */
export interface QueryRequest {
  /**
   * Normalized offset or cursor pagination settings.
   */
  pagination: QueryPagination;
  /**
   * Sort descriptors applied in order.
   *
   * When empty, the resource-level `query.sort.defaults` list is used.
   */
  sorting: QuerySorting;
  /**
   * Top-level filters combined with an implicit `and`.
   *
   * Add nested `group` nodes only when you need custom boolean logic.
   * Scope filters are merged into this array automatically at runtime.
   */
  filters: QueryFilters;
  /**
   * Free-text search settings.
   */
  search: QuerySearchRequest;
  /**
   * Arbitrary transport context sent by the caller.
   *
   * The package does not inspect this object directly; it is available to your strategies.
   */
  context: Record<string, unknown>;
  /**
   * Optional facet requests to resolve alongside the main query.
   */
  facets?: QueryFacetRequest[];
}

/**
 * Filters accepted by a {@link QueryRequestInput}: nodes, or a function that builds them with the
 * typed filter builder, as `query.scope` does.
 */
export type QueryFiltersInput<TField extends string = string> =
  | QueryFilterNode<TField>[]
  | QueryFiltersBuild<TField>;

/**
 * The builder form of {@link QueryFiltersInput}, declared as a method so requests stay covariant
 * in `TField`: a helper typed `QueryRequestInput<"status" | "id">` passes to the resource.
 */
type QueryFiltersBuild<TField extends string> = {
  build(filters: QueryFilterBuilder<TField>): QueryFilterInput<TField>;
}["build"];

/**
 * Request payload accepted by resource query methods. Every key is optional: an omitted key falls
 * back to the resource's defaults (`resource.query({})` reads the first default page).
 *
 * `TField` is the resource's public field paths (`typeof resource.$infer.request`), so sorting,
 * filters, search and facets are checked against them at compile time.
 *
 * Request context belongs to the server-side `resource.query({ context })` call, so validators
 * deliberately omit it from the transport payload.
 */
export interface QueryRequestInput<TField extends string = string> {
  pagination?: QueryPaginationInput;
  /** Sort descriptors applied in order. Empty or omitted: the resource's `query.sort.defaults`. */
  sorting?: QuerySortDescriptor<TField>[];
  /** Top-level filters combined with an implicit `and`, or a function building them. */
  filters?: QueryFiltersInput<TField>;
  /** Free-text search: a string searches the default search fields. */
  search?: QuerySearchInput<TField>;
  /** Facets to resolve alongside the page. */
  facets?: QueryFacetRequest<TField>[];
  /** @deprecated Pass trusted context through `resource.query({ context })` instead. */
  context?: Record<string, unknown>;
}

/**
 * Result returned from `resource.query(...)`.
 */
export interface QueryResponse<TRow = Record<string, unknown>> {
  /**
   * Hydrated rows for the current page.
   */
  rows: TRow[];
  /**
   * Metadata for the selected pagination mode and count policy.
   */
  pageInfo: QueryPageInfo;
  /**
   * Optional facet payloads.
   *
   * Present when requested and resolved either by the built-in facet resolver or a custom strategy.
   */
  facets?: QueryFacetResult[];
}

/** What a custom `strategy.query` returns: the same shape as {@link QueryResponse}. */
export type QueryStrategyResponse<TRow = Record<string, unknown>> = QueryResponse<TRow>;

/**
 * IDs-only result returned by `resource.queryIds(...)`.
 */
export interface QueryIdsResponse<TId = unknown> {
  /**
   * Ordered page IDs.
   */
  ids: TId[];
  /**
   * Metadata for the selected pagination mode and count policy.
   */
  pageInfo: QueryPageInfo;
}

/**
 * The statement returned by `resource.idsQuery(...)`: `select id from <root> where <scope, filters,
 * search>`, without order or page. Embed it rather than run it: `inArray(table.id, ids)`,
 * `exists(...)`, `db.$with("ids").as(ids)` or `ids.as("ids")`.
 *
 * Its `where` holds the resource scope, so it is not a query builder: it has no `where`, joins
 * or limits, at runtime or in its type.
 */
export interface QueryIdsSubquery<
  TSelection extends ColumnsSelection = { id: unknown },
  TId = unknown,
> extends SQLWrapper {
  /** Type information only: `result` exists in the type, never at runtime. */
  readonly _: { readonly selectedFields: TSelection; readonly result: Array<{ id: TId }> };
  getSQL(): SQL;
  /** The selected `{ id }` field, as `db.$with(...).as(...)` reads it. */
  getSelectedFields(): TSelection;
  /** The SQL text and parameters, for logging and tests. */
  toSQL(): { sql: string; params: unknown[] };
  /** Name the statement so it can be joined or selected from as a subquery. */
  as<TAlias extends string>(alias: TAlias): SubqueryWithSelection<TSelection, TAlias>;
}

/** The root table's `id` column, as `idsQuery` selects it. */
export type QueryRootIdSelection<
  TSchema extends QueryEngineSchema,
  TRoot extends keyof TSchema,
> = TSchema[TRoot] extends { _: { columns: { id: infer TColumn } } }
  ? TColumn extends ColumnsSelection[string]
    ? { id: TColumn }
    : { id: SQL<unknown> }
  : { id: SQL<unknown> };

/**
 * Trusted server-side limits for one resource execution.
 *
 * These values are not part of the transport request or generated request schemas. Keep them
 * application-owned and never derive them from client input.
 */
export interface ResourceQueryExecutionOptions {
  /** Maximum page size accepted for this execution. */
  maxPageSize?: number;
}

export type QueryScanRequest<TField extends string = string> = Pick<
  QueryRequestInput<TField>,
  "filters" | "sorting" | "search"
>;

export interface QueryScanBatch<TRow> {
  rows: TRow[];
  totalRows?: number;
}

/**
 * A single facet request.
 */
export interface QueryFacetRequest<TField extends string = string> {
  /**
   * Field path to aggregate.
   */
  key: TField;
  /**
   * Facet filter mode.
   *
   * - `exclude-self`: removes filters on the same field before computing buckets.
   * - `include-self`: keeps current self-filters applied.
   */
  mode?: "exclude-self" | "include-self";
  /**
   * Optional free-text bucket search.
   */
  search?: string;
  /**
   * Maximum number of facet options to return.
   */
  limit?: number;
  /**
   * Pagination cursor returned as `nextCursor` by a previous facet response.
   */
  cursor?: string | null;
  /**
   * Also count the rows where the field is empty (the `isEmpty` filter), returned as `missing`.
   */
  missing?: boolean;
}

/**
 * One option inside a facet bucket list.
 */
export interface QueryFacetOption {
  /**
   * Raw grouped value for the bucket.
   */
  value: unknown;
  /**
   * Number of rows matching this facet option.
   */
  count: number;
}

/**
 * Aggregated response for a single facet field.
 *
 * `status` narrows the result: `ok` carries buckets, `skipped` means the request's count was
 * capped and `facets.whenCapped` is `"skip"`. Skipped facets come back with empty `options`.
 *
 * The engine always sets `status`. It is optional in the type so that facets built by hand, such
 * as the ones a custom strategy returns, keep compiling: an absent `status` means `ok`.
 */
export interface QueryFacetResult<TField extends string = string> extends QueryFacetBase<TField> {
  /** `"ok"` when absent. `"skipped"` comes with `reason: "above-cap"`. */
  status?: "ok" | "skipped";
  reason?: "above-cap";
}

/** A {@link QueryFacetResult} as a union on `status`, for narrowing in a `switch`. */
export type QueryFacetOutcome<TField extends string = string> = QueryFacetBase<TField> &
  ({ status?: "ok" } | { status: "skipped"; reason: "above-cap" });

/** Facet payload without `status`. */
export interface QueryFacetBase<TField extends string = string> {
  /**
   * Faceted field path.
   */
  key: TField;
  /**
   * Bucketed facet values for this field.
   */
  options: QueryFacetOption[];
  /**
   * Rows where the field is empty, when the request asked for `missing`.
   */
  missing?: number;
  /**
   * Cursor for the next page of facet buckets, or `null` when exhausted.
   */
  nextCursor?: string | null;
  /**
   * Total bucket count before facet pagination.
   */
  total?: number;
}

/**
 * Wrapper returned by `resource.queryFacets(...)`.
 */
export interface QueryFacetsResponse<TField extends string = string> {
  facets: QueryFacetResult<TField>[];
}

/** What a custom `strategy.facets` returns: the same shape as {@link QueryFacetsResponse}. */
export type QueryFacetsStrategyResponse<TField extends string = string> =
  QueryFacetsResponse<TField>;

export type QueryEngineDb = {
  query: Record<string, { findMany: (args?: any) => Promise<any[]> }>;
};

export type QueryEngineTable = { _: { columns: Record<string, unknown> } };

export type QueryEngineSchema = Record<string, unknown>;

type QueryEngineTableKey<TSchema extends QueryEngineSchema> = {
  [TKey in keyof TSchema]-?: TSchema[TKey] extends QueryEngineTable ? TKey : never;
}[keyof TSchema];

export type QueryEngineRelations = Record<
  string,
  {
    relations?: Record<
      string,
      {
        targetTableName: string;
        relationType: "one" | "many";
        optional?: boolean;
        sourceColumns: unknown[];
        targetColumns: unknown[];
      }
    >;
  }
>;

export type QueryRootKey<TDb extends QueryEngineDb, TSchema extends QueryEngineSchema> = Extract<
  keyof TDb["query"] & QueryEngineTableKey<TSchema>,
  string
>;

type FindManyArg<
  TDb extends QueryEngineDb,
  TSchema extends QueryEngineSchema,
  TRoot extends QueryRootKey<TDb, TSchema>,
> = Parameters<TDb["query"][TRoot]["findMany"]>[0];

export type QueryWith<
  TDb extends QueryEngineDb,
  TSchema extends QueryEngineSchema,
  TRoot extends QueryRootKey<TDb, TSchema>,
> =
  NonNullable<FindManyArg<TDb, TSchema, TRoot>> extends { with?: infer TWith }
    ? NonNullable<TWith>
    : never;

/**
 * The row of a root table, from the table's own `$inferSelect`.
 *
 * Reading it off `ReturnType<typeof db.query[table].findMany>` stopped working with
 * drizzle-orm 1.0.0-rc.5: its generic config resolves to the constraint there, and every
 * column comes back as `unknown`. The `findMany` path stays as a fallback for entries
 * without `$inferSelect`.
 */
export type QueryRowShape<
  TDb extends QueryEngineDb,
  TSchema extends QueryEngineSchema,
  TRoot extends QueryRootKey<TDb, TSchema>,
> = TSchema[TRoot] extends { $inferSelect: infer TRow extends GenericObject }
  ? TRow
  : Awaited<ReturnType<TDb["query"][TRoot]["findMany"]>> extends Array<infer TRow>
    ? Extract<TRow, GenericObject>
    : GenericObject;

type RelationSelection<TSelection> = TSelection extends { with?: infer TNested }
  ? [Extract<TNested, object>] extends [never]
    ? undefined
    : Extract<TNested, object>
  : undefined;

type RelationResultRowShape<
  TDb extends QueryEngineDb,
  TSchema extends QueryEngineSchema,
  TRelations extends QueryEngineRelations,
  TRoot extends QueryRootKey<TDb, TSchema>,
  TRelation extends RelationKey<TRelations, TRoot>,
  TSelection,
> =
  Extract<
    RelationTargetTableName<TRelations, TRoot, TRelation>,
    QueryRootKey<TDb, TSchema>
  > extends infer TTarget extends QueryRootKey<TDb, TSchema>
    ? QueryResultRowShape<TDb, TSchema, TRelations, TTarget, RelationSelection<TSelection>>
    : never;

type QueryRelationResultShape<
  TDb extends QueryEngineDb,
  TSchema extends QueryEngineSchema,
  TRelations extends QueryEngineRelations,
  TRoot extends QueryRootKey<TDb, TSchema>,
  TRelation extends RelationKey<TRelations, TRoot>,
  TSelection,
> = RootRelations<TRelations, TRoot>[TRelation] extends infer TRelationConfig
  ? TRelationConfig extends { relationType: "many" }
    ? RelationResultRowShape<TDb, TSchema, TRelations, TRoot, TRelation, TSelection>[]
    : TRelationConfig extends { relationType: "one" }
      ? | RelationResultRowShape<TDb, TSchema, TRelations, TRoot, TRelation, TSelection>
        | (true extends (TRelationConfig extends { optional?: infer TOptional } ? TOptional : false)
            ? null
            : never)
      : never
  : never;

type QueryRelationsRowShape<
  TDb extends QueryEngineDb,
  TSchema extends QueryEngineSchema,
  TRelations extends QueryEngineRelations,
  TRoot extends QueryRootKey<TDb, TSchema>,
  TWith extends object,
> = {
  [TRelation in Extract<keyof TWith, RelationKey<TRelations, TRoot>>]: QueryRelationResultShape<
    TDb,
    TSchema,
    TRelations,
    TRoot,
    TRelation,
    TWith[TRelation]
  >;
};

export type QueryResultRowShape<
  TDb extends QueryEngineDb,
  TSchema extends QueryEngineSchema,
  TRelations extends QueryEngineRelations,
  TRoot extends QueryRootKey<TDb, TSchema>,
  TWith extends object | undefined,
> = TWith extends object
  ? QueryRowShape<TDb, TSchema, TRoot> &
      QueryRelationsRowShape<TDb, TSchema, TRelations, TRoot, TWith>
  : QueryRowShape<TDb, TSchema, TRoot>;

/** Which columns a field path may end on: every column, or only text ones. */
type ColumnKind = "all" | "text";

type TextDataType = "string" | "string enum" | "custom";

/**
 * Whether a column (or virtual field) holds text. Drizzle types `pgEnum()` columns like
 * `text({ enum })` ones, so both pass; `checkIndexes()` warns about the enum at runtime.
 * A column without a typed `dataType` (a hand-written mock) passes.
 */
type IsTextColumn<TColumn> = TColumn extends {
  readonly resolve: (...args: any[]) => unknown;
  readonly kind: infer TKind;
}
  ? "text" extends TKind
    ? true
    : false
  : TColumn extends { _: { dataType: infer TDataType } }
    ? [Extract<TDataType, TextDataType>] extends [never]
      ? string extends TDataType
        ? true
        : false
      : true
    : true;

type RootColumnKey<
  TSchema extends QueryEngineSchema,
  TRoot extends keyof TSchema,
  TKind extends ColumnKind = "all",
> = TSchema[TRoot] extends QueryEngineTable
  ? TKind extends "text"
    ? {
        [TKey in Extract<keyof TSchema[TRoot]["_"]["columns"], string>]: IsTextColumn<
          TSchema[TRoot]["_"]["columns"][TKey]
        > extends true
          ? TKey
          : never;
      }[Extract<keyof TSchema[TRoot]["_"]["columns"], string>]
    : Extract<keyof TSchema[TRoot]["_"]["columns"], string>
  : never;

type RootRelations<
  TRelations extends QueryEngineRelations,
  TRoot extends keyof TRelations,
> = TRelations[TRoot] extends { relations: infer TRel }
  ? Extract<TRel, Record<string, unknown>>
  : never;

type RelationKey<TRelations extends QueryEngineRelations, TRoot extends keyof TRelations> = Extract<
  keyof RootRelations<TRelations, TRoot>,
  string
>;

type RelationTargetTableName<
  TRelations extends QueryEngineRelations,
  TRoot extends keyof TRelations,
  TRelation extends RelationKey<TRelations, TRoot>,
> = RootRelations<TRelations, TRoot>[TRelation] extends { targetTableName: infer TTarget }
  ? Extract<TTarget, string>
  : never;

type QueryTypeDepth = 0 | 1 | 2 | 3 | 4 | 5 | 6;

type DecrementDepth<TDepth extends QueryTypeDepth> = [TDepth] extends [6]
  ? 5
  : [TDepth] extends [5]
    ? 4
    : [TDepth] extends [4]
      ? 3
      : [TDepth] extends [3]
        ? 2
        : [TDepth] extends [2]
          ? 1
          : [TDepth] extends [1]
            ? 0
            : 0;

export type QueryRelationsConfig<
  TRelations extends QueryEngineRelations,
  TRoot extends keyof TRelations,
  TDepth extends QueryTypeDepth = 4,
> = [TDepth] extends [0]
  ? never
  : [RelationKey<TRelations, TRoot>] extends [never]
    ? never
    : {
        [TRelation in RelationKey<TRelations, TRoot>]?:
          | true
          | {
              with?: QueryRelationsConfig<
                TRelations,
                Extract<RelationTargetTableName<TRelations, TRoot, TRelation>, keyof TRelations>,
                DecrementDepth<TDepth>
              >;
            };
      };

export type QueryRelationsSubset<TAvailable> = TAvailable extends object
  ? {
      [TKey in keyof TAvailable]?:
        | true
        | (TAvailable[TKey] extends { with?: infer TNested }
            ? { with?: QueryRelationsSubset<NonNullable<TNested>> }
            : never);
    }
  : never;

export type ResourceHydrationProfiles<TAvailable> = Record<
  string,
  QueryRelationsSubset<TAvailable>
>;

export interface ResourceHydrationConfig<
  TAvailable,
  TProfiles extends ResourceHydrationProfiles<TAvailable>,
> {
  profiles: TProfiles;
  defaults?: {
    query?: Extract<keyof TProfiles, string>;
    findById?: Extract<keyof TProfiles, string>;
  };
}

type HydrationProfiles<THydration> = THydration extends { profiles: infer TProfiles }
  ? TProfiles
  : never;

export type ResourceLoad<TAvailable, THydration> =
  | QueryRelationsSubset<TAvailable>
  | Extract<keyof HydrationProfiles<THydration>, string>;

type DefaultHydrationRelations<
  TAvailable,
  THydration,
  TOperation extends "query" | "findById",
> = THydration extends {
  profiles: infer TProfiles;
  defaults?: infer TDefaults;
}
  ? TDefaults extends Record<TOperation, infer TProfile>
    ? TProfile extends keyof TProfiles
      ? TProfiles[TProfile]
      : TAvailable
    : TAvailable
  : TAvailable;

export type ResolveResourceLoad<
  TAvailable,
  THydration,
  TOperation extends "query" | "findById",
  TLoad,
> = [TLoad] extends [undefined]
  ? DefaultHydrationRelations<TAvailable, THydration, TOperation>
  : TLoad extends keyof HydrationProfiles<THydration>
    ? HydrationProfiles<THydration>[TLoad]
    : TLoad extends QueryRelationsSubset<TAvailable>
      ? TLoad
      : never;

type PrefixPath<TPrefix extends string, TPath extends string> = `${TPrefix}.${TPath}`;

type ExtractNestedWith<TConfig> = TConfig extends { with?: infer TNested }
  ? NonNullable<TNested>
  : never;

type RelationFieldPath<
  TSchema extends QueryEngineSchema,
  TRelations extends QueryEngineRelations,
  TRoot extends keyof TSchema & keyof TRelations,
  TRelationConfig,
  TDepth extends QueryTypeDepth,
  TKind extends ColumnKind,
> =
  | RootColumnKey<TSchema, TRoot, TKind>
  | RelationPaths<TSchema, TRelations, TRoot, ExtractNestedWith<TRelationConfig>, TDepth, TKind>;

type RelationPaths<
  TSchema extends QueryEngineSchema,
  TRelations extends QueryEngineRelations,
  TRoot extends keyof TSchema & keyof TRelations,
  TWith,
  TDepth extends QueryTypeDepth,
  TKind extends ColumnKind = "all",
> = [TDepth] extends [0]
  ? never
  : [TWith] extends [never]
    ? never
    : TWith extends object
      ? {
          [TRelation in Extract<keyof TWith, string>]: TRelation extends RelationKey<
            TRelations,
            TRoot
          >
            ? PrefixPath<
                TRelation,
                RelationFieldPath<
                  TSchema,
                  TRelations,
                  Extract<
                    RelationTargetTableName<TRelations, TRoot, TRelation>,
                    keyof TSchema & keyof TRelations
                  >,
                  TWith[TRelation],
                  DecrementDepth<TDepth>,
                  TKind
                >
              >
            : never;
        }[Extract<keyof TWith, string>]
      : never;

export type QueryFieldPath<
  TSchema extends QueryEngineSchema,
  TRelations extends QueryEngineRelations,
  TRoot extends keyof TSchema & keyof TRelations,
  TWith,
  TDepth extends QueryTypeDepth = 4,
> =
  | RootColumnKey<TSchema, TRoot>
  | RelationPaths<TSchema, TRelations, TRoot, NonNullable<TWith>, TDepth>;

/** The {@link QueryFieldPath}s that end on a text column or a `virtual.text` field. */
export type QueryTextFieldPath<
  TSchema extends QueryEngineSchema,
  TRelations extends QueryEngineRelations,
  TRoot extends keyof TSchema & keyof TRelations,
  TWith,
  TDepth extends QueryTypeDepth = 4,
> =
  | RootColumnKey<TSchema, TRoot, "text">
  | RelationPaths<TSchema, TRelations, TRoot, NonNullable<TWith>, TDepth, "text">;

export interface FieldRegistryRelationStep {
  path: string;
  relationName: string;
  relationType: "one" | "many";
  sourceTableName: string;
  targetTableName: string;
  sourceColumns: unknown[];
  targetColumns: unknown[];
}

export interface FieldRegistryEntry {
  path: string;
  source: "root" | "relation";
  column: unknown;
  virtual?: VirtualField;
  tableName: string;
  relationPath: FieldRegistryRelationStep[];
  firstManyIndex: number;
  outerJoinSteps: FieldRegistryRelationStep[];
  isManyPath: boolean;
  sortable: boolean;
}

// Members are method signatures on purpose: they make a request built for a subset of a resource's
// fields (`QueryRequestInput<"status" | "id">`) assignable to the resource's own request type.
export interface QueryFilterBuilder<TField extends string> {
  /**
   * Reuse an existing condition object as-is.
   */
  condition(condition: QueryFilterCondition<TField>): QueryFilterCondition<TField>;
  /**
   * Combine nodes with `and`.
   */
  and(children: QueryFilterNode<TField>[]): QueryFilterGroup<TField>;
  /**
   * Combine nodes with `or`.
   */
  or(children: QueryFilterNode<TField>[]): QueryFilterGroup<TField>;
  /**
   * Compile a case-insensitive substring match.
   */
  contains(key: TField, value: unknown): QueryFilterCondition<TField>;
  /**
   * Compile an equality comparison.
   */
  is(key: TField, value: unknown): QueryFilterCondition<TField>;
  /**
   * Compile an `IN (...)` style comparison.
   */
  isAnyOf(key: TField, value: unknown): QueryFilterCondition<TField>;
  /**
   * Compile a non-equality comparison.
   */
  isNot(key: TField, value: unknown): QueryFilterCondition<TField>;
  /**
   * Match rows where the field is empty: null, `''`, an empty array, or no related row.
   */
  isEmpty(key: TField): QueryFilterCondition<TField>;
  /**
   * Match rows where the field holds a value.
   */
  isNotEmpty(key: TField): QueryFilterCondition<TField>;
  /**
   * Compile a strict greater-than comparison.
   */
  gt(key: TField, value: unknown): QueryFilterCondition<TField>;
  /**
   * Compile a greater-than-or-equal comparison.
   */
  gte(key: TField, value: unknown): QueryFilterCondition<TField>;
  /**
   * Compile a strict less-than comparison.
   */
  lt(key: TField, value: unknown): QueryFilterCondition<TField>;
  /**
   * Compile a less-than-or-equal comparison.
   */
  lte(key: TField, value: unknown): QueryFilterCondition<TField>;
  /**
   * Compile an inclusive range comparison.
   *
   * Example: `filters.between('createdAt', { from: '2026-01-01', to: '2026-01-31' })`
   */
  between(
    key: TField,
    value: {
      from?: unknown;
      to?: unknown;
    },
  ): QueryFilterCondition<TField>;
  /**
   * Semantic alias of `lt`, useful for temporal fields.
   */
  before(key: TField, value: unknown): QueryFilterCondition<TField>;
  /**
   * Semantic alias of `gt`, useful for temporal fields.
   */
  after(key: TField, value: unknown): QueryFilterCondition<TField>;
}

/**
 * Low-level helpers exposed to custom strategies.
 */
export interface QueryResourceUtils<
  TRow extends GenericObject = GenericObject,
  TWith extends object | undefined = Record<string, any>,
> {
  /**
   * Lowercase-normalize arbitrary input for case-insensitive matching.
   */
  normalizeString: (value: unknown) => string;
  /**
   * Compile a single filter condition into a Drizzle SQL fragment.
   */
  compileCondition: (condition: QueryFilterCondition) => SQL;
  /**
   * Compile a full filter tree into a Drizzle SQL fragment.
   */
  compileFilterNode: (node: QueryFilterNode) => SQL;
  /**
   * Normalize top-level request filters into a root `and` group.
   */
  normalizeFilters: (filters: QueryRequest["filters"]) => QueryFilterGroup;
  /**
   * Compile the current search request into a Drizzle SQL fragment.
   */
  compileSearch: (search: QueryRequest["search"]) => SQL | undefined;
  /**
   * Compile resource sorting into Drizzle `orderBy(...)` arguments.
   */
  compileOrderBy: (
    sorting: QueryRequest["sorting"],
  ) => Array<SQL | PgColumn | SQL.Aliased<unknown>>;
  /**
   * Build the combined search + filter `where` clause for a request.
   */
  buildWhereClause: (request: QueryRequest) => SQL | undefined;
  /**
   * Execute the built-in IDs query.
   *
   * Useful when you want to wrap the default behavior with additional strategy logic.
   */
  executeIdsQuery: (args: {
    request: QueryRequest;
    rowCount?: number;
    /** A count already resolved for this request, so the page does not count again. */
    pageCount?: QueryPageCount;
  }) => Promise<QueryIdsResponse<TRow extends { id: infer TId } ? TId : unknown>>;
  /**
   * Build the statement selecting every ID the request matches, without order or page.
   */
  buildIdsQuery: (request: QueryRequest) => QueryIdsSubquery;
  scanIds: <TResult>(
    args: {
      request: QueryRequest;
      batchSize: number;
      count: QueryScanCountMode;
      signal?: AbortSignal;
    },
    consume: (batches: AsyncIterable<{ ids: unknown[]; totalRows?: number }>) => Promise<TResult>,
  ) => Promise<TResult>;
  /**
   * Hydrate rows by ID using Drizzle relational queries.
   */
  executeRowsQuery: (args: {
    projection?: Projection;
    ids: Array<TRow extends { id: infer TId } ? TId : unknown>;
    request?: QueryRequest;
    relations?: QueryRelationsSubset<TWith>;
  }) => Promise<TRow[]>;
  /**
   * Execute the built-in IDs query followed by row hydration.
   */
  executeHydratedPage: (args: {
    projection?: Projection;
    rowCount?: number;
    request: QueryRequest;
    relations?: QueryRelationsSubset<TWith>;
  }) => Promise<QueryResponse<TRow>>;
  /**
   * Resolve requested facets using the built-in facet engine.
   */
  resolveFacets: (args: {
    request: QueryRequest;
    facets: QueryFacetRequest[];
  }) => Promise<QueryFacetsResponse>;
  /**
   * Inspect a field path in the resource registry.
   */
  executeSummaryQuery: (args: {
    request: QueryRequest;
    summary: (fields: Record<string, any>) => Record<string, SQL | SQL.Aliased>;
    includeCount?: boolean;
  }) => Promise<{
    summary: Record<string, unknown>;
    rowCount?: number;
  }>;
  resolveField: (path: string) => FieldRegistryEntry | undefined;
}

/**
 * Search configuration for `defineResource(...).query.search`.
 */
export interface ResourceQuerySearchConfig<TField extends string> {
  /**
   * Explicitly searchable field paths.
   *
   * When omitted, every registered field is considered searchable.
   */
  allowed?: readonly TField[];
  /**
   * Search fields used when `request.search.fields` is empty.
   *
   * Example:
   * ```ts
   * defaults: ['fullName', 'department.company.name']
   * ```
   */
  defaults?: readonly TField[];
}

/**
 * Sort configuration for `defineResource(...).query.sort`.
 */
export interface ResourceQuerySortConfig<TField extends string> {
  /**
   * Field paths that may still exist in filters/search, but should not be sortable.
   */
  disabled?: readonly TField[];
  /**
   * Fallback sorting applied when `request.sorting` is empty.
   *
   * Example:
   * ```ts
   * defaults: [{ key: 'id', dir: 'asc' }]
   * ```
   */
  defaults?: readonly QuerySortDescriptor<TField>[];
  /**
   * Where rows with a null value go, whatever the direction. PostgreSQL's own default puts nulls
   * last ascending and first descending. A string applies to every field, a map to the fields it
   * names; the engine's `defaults.sort.nulls` applies to the others.
   *
   * Example: `nulls: "last"` keeps rows without a `completedAt` at the end of both directions.
   * A column declared `notNull` keeps a plain `order by`, so its indexes keep serving it.
   */
  nulls?: QuerySortNulls | Partial<Record<TField, QuerySortNulls>>;
}

/** Where null values sort. */
export type QuerySortNulls = "first" | "last";

export interface ResourceQueryFiltersConfig<
  TField extends string,
  TTextField extends string = TField,
> {
  /**
   * Fields removed from the public registry entirely.
   *
   * Hidden fields cannot be filtered, searched, sorted, or faceted.
   */
  hidden?: readonly TField[];
  /**
   * Fields present in the registry but not accepted in filters.
   */
  disabled?: readonly TField[];
  /**
   * Text fields whose equality filters preserve the database value's casing.
   *
   * `contains` and free-text search keep their case-insensitive behavior. Only text columns
   * (`text`, `varchar`, `char`) and `virtual.text` fields are accepted: other columns compare
   * exactly already.
   */
  caseSensitive?: readonly TTextField[];
}

export interface ResourceQueryFacetsConfig<TField extends string> {
  /**
   * Field paths allowed in facet requests.
   *
   * When omitted, every registered field is considered facetable.
   */
  allowed?: readonly TField[];
  /**
   * What to do with facets when the request's count is `capped` or `estimated` and the cap is hit.
   *
   * - `"run"` (default): compute the facets anyway.
   * - `"skip"`: do not compute them; each requested facet comes back with `status: "skipped"`.
   */
  whenCapped?: "skip" | "run";
  /**
   * Estimated rows the facets read, above which every facet runs as its own statement (at most
   * four at a time) instead of facets sharing one `GROUPING SETS` statement. A `GROUPING SETS`
   * statement runs on one CPU; a single-facet statement can use parallel workers, and the
   * statements overlap. Default 100,000.
   *
   * Above a positive threshold, two kinds of facets still share a statement, which reads the table
   * once with parallel workers: root columns whose values multiply to at most 4,096 groups
   * (`pg_stats.n_distinct`) are grouped in one pass, and relation facets on the same foreign key
   * share one `facet_weights` count per key. `0` keeps every facet in its own statement.
   *
   * The estimate is the root table's `pg_class.reltuples`, read once per database object and
   * reused for five minutes (a transaction passed in with `db` reuses the engine database's). A request that
   * filters or searches on the root table's own columns is judged by the planner's estimate of the
   * rows it matches, so a narrow request keeps the cheaper shared statement; a filter through a
   * relation has no estimate, and the table size decides. `0` always runs facets separately and
   * `Infinity` always shares one statement. The engine shares one statement when PostgreSQL has no
   * estimate. When facets are split, at most four statements of a request run at once (the cap is
   * per request, not per pool), one after the other in a transaction the caller passed in, which makes splitting worth less below about 200,000 rows.
   */
  splitAbove?: number;
}

export interface ResourceQueryPaginationConfig {
  /** Pagination modes accepted by this resource. Offset pagination is enabled by default. */
  modes?: readonly QueryPagination["mode"][];
  /**
   * Most rows a `capped` count reads (default 10,000). Set by the resource, never by clients.
   * `estimated` counts at or below this size are replaced by an exact `capped` count.
   */
  countCap?: number;
  /**
   * The most expensive count a client gets (default `"capped"`). Counts cost, from cheapest:
   * `none`, `estimated`, `capped`, `exact`. A request asking for more is lowered to this mode, and
   * `pageInfo.count` says which one ran. A request asking for less keeps it: `none` stays `none`.
   * `scan({ count: "exact" })` is never lowered.
   */
  maxCount?: QueryCountMode;
}

export interface ResourceQueryPaginationDefaultsConfig {
  /** Default mode used when a validator supplies an omitted pagination object. */
  mode?: QueryPagination["mode"];
  /** Offset page fallback. */
  pageIndex?: number;
  /** Shared page-size fallback. */
  pageSize?: number;
  /** Count fallback for the default mode. Offset defaults to exact and cursor to none. */
  count?: QueryCountMode;
}

/**
 * Request defaults applied before strategies run.
 */
export interface ResourceQueryDefaultsConfig {
  /**
   * Pagination fallback values.
   */
  pagination?: ResourceQueryPaginationDefaultsConfig;
  /**
   * Sorting fallback values.
   */
  sorting?: Readonly<QueryRequest["sorting"]>;
}

/** Upper bounds applied to every request, including requests that bypass a validator. */
export interface ResourceQueryValidationConfig {
  maxPageSize?: number;
  maxCursorLength?: number;
  /** Highest one-based offset page index accepted. Unlimited by default. */
  maxPageIndex?: number;
  maxFilterDepth?: number;
  maxFilterNodes?: number;
  maxFacetCount?: number;
  maxFacetLimit?: number;
}

/**
 * Defaults shared by every resource of an engine: `createQueryEngine({ defaults })`. A resource's
 * own `query` settings win, section by section.
 */
export interface QueryEngineDefaultsConfig {
  /** Pagination limits (`modes`, `countCap`, `maxCount`) and fallbacks (`mode`, `pageSize`...). */
  pagination?: ResourceQueryPaginationConfig & ResourceQueryPaginationDefaultsConfig;
  validation?: ResourceQueryValidationConfig;
  facets?: Pick<ResourceQueryFacetsConfig<never>, "whenCapped" | "splitAbove">;
  sort?: { nulls?: QuerySortNulls };
}

/**
 * Narrows what a request may filter, sort, search and facet on. Never widens the resource's own
 * `query` settings: every rule only removes fields.
 */
/** Every relation path above a field: `"customer.group.name"` gives `"customer" | "customer.group"`. */
export type QueryFieldRelationPath<TField extends string> =
  TField extends `${infer THead}.${infer TRest}`
    ? THead | `${THead}.${QueryFieldRelationPath<TRest>}`
    : never;

/** A field, or a relation path standing for every field under it. */
export type QueryFieldRulePath<TField extends string> = TField | QueryFieldRelationPath<TField>;

/**
 * Field rules. Each list takes field paths or relation paths: `hidden: ["customer"]` hides every
 * field under `customer`.
 */
export interface ResourceFieldAccessRules<TField extends string = string> {
  /** Fields that cannot be filtered, sorted, searched or faceted. */
  hidden?: readonly QueryFieldRulePath<TField>[];
  filters?: { disabled?: readonly QueryFieldRulePath<TField>[] };
  sort?: { disabled?: readonly QueryFieldRulePath<TField>[] };
  /**
   * `allowed`: only these fields may be searched (intersected with `query.search.allowed`).
   * `disabled`: these fields may not be searched.
   */
  search?: {
    allowed?: readonly QueryFieldRulePath<TField>[];
    disabled?: readonly QueryFieldRulePath<TField>[];
  };
  /**
   * `allowed`: only these fields may be faceted (intersected with `query.facets.allowed`).
   * `disabled`: these fields may not be faceted.
   */
  facets?: {
    allowed?: readonly QueryFieldRulePath<TField>[];
    disabled?: readonly QueryFieldRulePath<TField>[];
  };
}

/**
 * What a view lets a request query, on top of what it selects.
 *
 * - `"selected"`: only the fields the view selects (`rel: true` stands for the related table's
 *   visible columns).
 * - `{ from: "selected", include, exclude }`: the selected fields, plus `include`, minus `exclude`.
 * - A {@link ResourceFieldAccessRules} object: those rules.
 */
export type ResourceViewQueryable<TField extends string = string> =
  | "selected"
  | {
      from: "selected";
      include?: readonly QueryFieldRulePath<TField>[];
      exclude?: readonly QueryFieldRulePath<TField>[];
    }
  | ResourceFieldAccessRules<TField>;

/**
 * `query.access(context)`: the fields this caller may query. `{ view }` applies that view's
 * `queryable` (its selected fields when it has none); `null` or `undefined` leaves the resource's
 * own rules.
 */
export type ResourceQueryAccess<
  TField extends string,
  TContext extends GenericObject,
  TViewName extends string = string,
> = (
  context: TContext,
) => { view: TViewName } | ResourceFieldAccessRules<TField> | null | undefined;

/** A validator-local restriction merged with a resource contract. */
export interface QueryRequestSchemaOverride<TField extends string = string> {
  defaults?: ResourceQueryDefaultsConfig;
  limits?: ResourceQueryValidationConfig;
  allow?: {
    filters?: readonly TField[];
    sorting?: readonly TField[];
    search?: readonly TField[];
    facets?: readonly TField[];
    pagination?: readonly QueryPagination["mode"][];
  };
}

/** Fully resolved policy consumed by an integration validator. */
export interface QueryRequestContract<TField extends string = string> {
  filters: Set<TField>;
  sorting: Set<TField>;
  search: Set<TField>;
  facets: Set<TField>;
  pagination: Set<QueryPagination["mode"]>;
  defaults: ResourceQueryDefaultsConfig;
  limits: Required<ResourceQueryValidationConfig>;
}

/**
 * Arguments shared by `strategy.query`, `strategy.ids`, and `strategy.rows`.
 */
export interface ResourceQueryStrategyIdsArgs<
  TDb extends QueryEngineDb,
  TSchema extends QueryEngineSchema,
  TRelations extends QueryEngineRelations,
  TRoot extends QueryRootKey<TDb, TSchema>,
  TWith extends object | undefined,
  TContext extends GenericObject,
  TRow extends GenericObject,
> {
  /**
   * Fully normalized request, after scope filters and defaults are applied.
   */
  request: QueryRequest;
  /**
   * Optional caller context passed from `resource.query*({ context })`.
   */
  context?: TContext;
  /**
   * Resource metadata and query helpers for the current root.
   */
  resource: QueryResource<TDb, TSchema, TRelations, TRoot, TWith, TContext, TRow>;
  /**
   * Built-in SQL and execution helpers you can compose inside custom strategies.
   */
  utils: QueryResourceUtils<TRow, TWith>;
}

export interface ResourceQueryStrategyQueryArgs<
  TDb extends QueryEngineDb,
  TSchema extends QueryEngineSchema,
  TRelations extends QueryEngineRelations,
  TRoot extends QueryRootKey<TDb, TSchema>,
  TWith extends object | undefined,
  TContext extends GenericObject,
  TRow extends GenericObject,
> extends ResourceQueryStrategyIdsArgs<TDb, TSchema, TRelations, TRoot, TWith, TContext, TRow> {
  /** Resolved relation tree for the current hydration profile or inline override. */
  relations: QueryRelationsSubset<TWith> | undefined;
}

export interface ResourceQueryStrategyRowsArgs<
  TDb extends QueryEngineDb,
  TSchema extends QueryEngineSchema,
  TRelations extends QueryEngineRelations,
  TRoot extends QueryRootKey<TDb, TSchema>,
  TWith extends object | undefined,
  TContext extends GenericObject,
  TRow extends GenericObject,
> extends ResourceQueryStrategyQueryArgs<TDb, TSchema, TRelations, TRoot, TWith, TContext, TRow> {
  /**
   * Ordered page IDs selected by a prior IDs step.
   */
  ids: Array<TRow extends { id: infer TId } ? TId : unknown>;
}

export interface ResourceQueryStrategyFacetsArgs<
  TDb extends QueryEngineDb,
  TSchema extends QueryEngineSchema,
  TRelations extends QueryEngineRelations,
  TRoot extends QueryRootKey<TDb, TSchema>,
  TWith extends object | undefined,
  TContext extends GenericObject,
  TRow extends GenericObject,
  TFacetKey extends string = string,
> extends ResourceQueryStrategyIdsArgs<TDb, TSchema, TRelations, TRoot, TWith, TContext, TRow> {
  /**
   * Requested facets to resolve.
   */
  facets: QueryFacetRequest<TFacetKey>[];
}

/**
 * Optional execution overrides for a resource.
 */
export interface ResourceQueryStrategyConfig<
  TDb extends QueryEngineDb,
  TSchema extends QueryEngineSchema,
  TRelations extends QueryEngineRelations,
  TRoot extends QueryRootKey<TDb, TSchema>,
  TWith extends object | undefined,
  TContext extends GenericObject,
  TRow extends GenericObject,
> {
  /**
   * Full-page override for `resource.query(...)`.
   *
   * If provided, the package skips the built-in `ids -> rows` pipeline.
   */
  query?: (
    args: ResourceQueryStrategyQueryArgs<TDb, TSchema, TRelations, TRoot, TWith, TContext, TRow>,
  ) => Promise<QueryStrategyResponse<TRow>>;
  /**
   * IDs-stage override.
   *
   * Use this when you need custom pagination or SQL selection but still want built-in row hydration.
   */
  ids?: (
    args: ResourceQueryStrategyIdsArgs<TDb, TSchema, TRelations, TRoot, TWith, TContext, TRow>,
  ) => Promise<QueryIdsResponse<TRow extends { id: infer TId } ? TId : unknown>>;
  /**
   * Row-hydration override.
   *
   * Use this when the default Drizzle `findMany({ where: { id: { in: ids } }, with })` call is insufficient.
   */
  rows?: (
    args: ResourceQueryStrategyRowsArgs<TDb, TSchema, TRelations, TRoot, TWith, TContext, TRow>,
  ) => Promise<TRow[]>;
  /**
   * Facet override used by both `resource.queryFacets(...)` and `resource.query(...)` when facets are requested.
   */
  facets?: <TFacetKey extends string = string>(
    args: ResourceQueryStrategyFacetsArgs<
      TDb,
      TSchema,
      TRelations,
      TRoot,
      TWith,
      TContext,
      TRow,
      TFacetKey
    >,
  ) => Promise<QueryFacetsStrategyResponse<TFacetKey>>;
}

/**
 * Declarative resource configuration under `defineResource(...).query`.
 */
export interface ResourceQueryConfig<
  TDb extends QueryEngineDb,
  TSchema extends QueryEngineSchema,
  TRelations extends QueryEngineRelations,
  TRoot extends QueryRootKey<TDb, TSchema>,
  TWith extends object | undefined,
  TContext extends GenericObject,
> {
  /**
   * Scope filters automatically merged into every request.
   *
   * Example:
   * ```ts
   * scope: (filters, context) =>
   *   filters.and([filters.is('department.company.country', context.orgId)])
   * ```
   */
  scope?: QueryScopeHandler<QueryFieldPath<TSchema, TRelations, TRoot, TWith>, TContext>;
  /**
   * Searchable field configuration.
   */
  search?: ResourceQuerySearchConfig<QueryFieldPath<TSchema, TRelations, TRoot, TWith>>;
  /**
   * Sort configuration.
   */
  sort?: ResourceQuerySortConfig<QueryFieldPath<TSchema, TRelations, TRoot, TWith>>;
  /**
   * Filter visibility and availability configuration.
   */
  filters?: ResourceQueryFiltersConfig<
    QueryFieldPath<TSchema, TRelations, TRoot, TWith>,
    QueryTextFieldPath<TSchema, TRelations, TRoot, TWith>
  >;
  /**
   * Facet configuration.
   */
  facets?: ResourceQueryFacetsConfig<QueryFieldPath<TSchema, TRelations, TRoot, TWith>>;
  /** Pagination modes exposed by this resource. */
  pagination?: ResourceQueryPaginationConfig;
  /**
   * Request defaults applied before strategies run.
   */
  defaults?: ResourceQueryDefaultsConfig;
  /** Defensive limits for request complexity and result size. */
  validation?: ResourceQueryValidationConfig;
  /**
   * The fields this caller may filter, sort, search and facet on, decided per request from the
   * context. Never widens the settings above; `scope` always runs, whatever it returns.
   *
   * Example: `access: (ctx) => (ctx.role === "admin" ? undefined : { view: "clientList" })`.
   */
  access?: ResourceQueryAccess<QueryFieldPath<TSchema, TRelations, TRoot, TWith>, TContext>;
}

export interface ResourceRuntimeQueryConfig<TField extends string> {
  search: {
    allowed: Set<TField>;
    defaults: TField[];
  };
  sort: {
    disabled: Set<TField>;
    /** Resolved `sort.nulls`: `fields` wins over `default`; neither means PostgreSQL's default. */
    nulls: {
      default?: QuerySortNulls;
      fields: Partial<Record<TField, QuerySortNulls>>;
    };
  };
  filters: {
    hidden: Set<TField>;
    disabled: Set<TField>;
    caseSensitive: Set<TField>;
  };
  facets: {
    allowed: Set<TField>;
    whenCapped: "skip" | "run";
    splitAbove: number;
  };
  pagination: {
    modes: Set<QueryPagination["mode"]>;
    countCap: number;
    maxCount: QueryCountMode;
  };
  defaults: ResourceQueryDefaultsConfig;
  validation: Required<ResourceQueryValidationConfig>;
}

type TypesEqual<TLeft, TRight> =
  (<T>() => T extends TLeft ? 1 : 2) extends <T>() => T extends TRight ? 1 : 2
    ? (<T>() => T extends TRight ? 1 : 2) extends <T>() => T extends TLeft ? 1 : 2
      ? true
      : false
    : false;

export type ResourceRowForLoad<
  TDb extends QueryEngineDb,
  TSchema extends QueryEngineSchema,
  TRelations extends QueryEngineRelations,
  TRoot extends QueryRootKey<TDb, TSchema>,
  TAvailable extends object | undefined,
  TRow extends GenericObject,
  TLoad,
> =
  TypesEqual<TRow, QueryResultRowShape<TDb, TSchema, TRelations, TRoot, TAvailable>> extends true
    ? QueryResultRowShape<TDb, TSchema, TRelations, TRoot, Extract<TLoad, object | undefined>>
    : TRow;

/**
 * The field paths a resource's requests are typed against. `any` for a resource typed with an
 * `any` schema (`QueryResource<any, any, ...>`), so code accepting any resource keeps accepting
 * every one: request types are checked in both directions and would otherwise never match.
 */
type ResourceRequestField<
  TSchema extends QueryEngineSchema,
  TRelations extends QueryEngineRelations,
  TRoot extends keyof TSchema & keyof TRelations,
  TWith,
> = 0 extends 1 & TSchema ? any : QueryFieldPath<TSchema, TRelations, TRoot, TWith>;

/** A batch of `resource.scanIds(...)`: matching IDs in sort order, without hydration. */
export interface QueryScanIdsBatch<TId = unknown> {
  ids: TId[];
  totalRows?: number;
}

export interface QueryResource<
  TDb extends QueryEngineDb = QueryEngineDb,
  TSchema extends QueryEngineSchema = QueryEngineSchema,
  TRelations extends QueryEngineRelations = QueryEngineRelations,
  TRoot extends QueryRootKey<TDb, TSchema> = QueryRootKey<TDb, TSchema>,
  TWith extends object | undefined = QueryWith<TDb, TSchema, TRoot> | undefined,
  TContext extends GenericObject = GenericObject,
  TRow extends GenericObject = QueryResultRowShape<TDb, TSchema, TRelations, TRoot, TWith>,
  THydration extends ResourceHydrationConfig<TWith, ResourceHydrationProfiles<TWith>> | undefined =
    undefined,
  /** Public field paths a request may name. Model-aware resources pass their own (virtuals in, private columns out). */
  TField extends string = ResourceRequestField<TSchema, TRelations, TRoot, TWith>,
> {
  /** Type-only row inference for operation defaults and named hydration profiles. */
  readonly $infer: {
    query: ResourceRowForLoad<
      TDb,
      TSchema,
      TRelations,
      TRoot,
      TWith,
      TRow,
      ResolveResourceLoad<TWith, THydration, "query", undefined>
    >;
    findById: ResourceRowForLoad<
      TDb,
      TSchema,
      TRelations,
      TRoot,
      TWith,
      TRow,
      ResolveResourceLoad<TWith, THydration, "findById", undefined>
    >;
    profiles: {
      [TProfile in keyof HydrationProfiles<THydration>]: ResourceRowForLoad<
        TDb,
        TSchema,
        TRelations,
        TRoot,
        TWith,
        TRow,
        HydrationProfiles<THydration>[TProfile]
      >;
    };
    /** The request this resource accepts, typed against its public field paths. */
    request: QueryRequestInput<TField>;
  };
  /**
   * Root table key registered for this resource.
   */
  key: TRoot;
  /** Drizzle schema used to derive this resource's row shape. */
  schema: TSchema;
  /** Drizzle relation graph used to derive selected nested row shapes. */
  relationGraph: TRelations;
  /** Complete relation capability graph used for field paths and hydration selections. */
  relations?: TWith;
  /** Named relation-hydration profiles and operation defaults. */
  hydration?: THydration;
  /** The views `query` and `findById` use when a call names neither a `view` nor a `load`. */
  defaultViews?: { query?: string; findById?: string };
  /**
   * Resolved field registry for root and relation paths.
   */
  fields: Map<string, FieldRegistryEntry>;
  /**
   * Check this resource's sorts, scope, search and facets against the indexes of its tables.
   * Without `live`, it reads only the Drizzle schema and returns at once.
   */
  checkIndexes: CheckIndexes;
  /**
   * Runtime-normalized query configuration.
   */
  queryConfig: ResourceRuntimeQueryConfig<TField>;
  /** Resolve a page of rows with pagination metadata and optional facets. */
  query: <
    const TLoad extends ResourceLoad<TWith, THydration> | undefined = undefined,
    TContextOverride extends TContext = TContext,
  >(args: {
    request?: QueryRequestInput<TField>;
    context?: TContextOverride;
    db?: QueryEngineDb;
    execution?: ResourceQueryExecutionOptions;
    load?: TLoad;
  }) => Promise<
    QueryResponse<
      ResourceRowForLoad<
        TDb,
        TSchema,
        TRelations,
        TRoot,
        TWith,
        TRow,
        ResolveResourceLoad<TWith, THydration, "query", TLoad>
      >
    >
  >;
  /**
   * Run `EXPLAIN` on the statements `query` would run for this request and report what is slow.
   * With `analyze: true` the statements run for real inside a transaction that is rolled back.
   * PostgreSQL only.
   */
  explain: <TContextOverride extends TContext = TContext>(args: {
    request?: QueryRequestInput<TField>;
    context?: TContextOverride;
    db?: QueryEngineDb;
    execution?: ResourceQueryExecutionOptions;
    /** Run the statements under `EXPLAIN ANALYZE, BUFFERS` for real timings and row counts. */
    analyze?: boolean;
    /** Also explain the summary, as `query({ summary: true })` runs it. */
    summary?: boolean;
  }) => Promise<ExplainReport>;
  scan: <
    TResult,
    const TLoad extends ResourceLoad<TWith, THydration> | undefined = undefined,
    TContextOverride extends TContext = TContext,
  >(
    args: {
      request?: QueryScanRequest<TField>;
      context?: TContextOverride;
      db?: QueryEngineDb;
      batchSize?: number;
      /** A scan reports an exact total or none; `capped` and `estimated` are rejected. */
      count?: QueryCountMode;
      signal?: AbortSignal;
      load?: TLoad;
    },
    consume: (
      batches: AsyncIterable<
        QueryScanBatch<
          ResourceRowForLoad<
            TDb,
            TSchema,
            TRelations,
            TRoot,
            TWith,
            TRow,
            ResolveResourceLoad<TWith, THydration, "query", TLoad>
          >
        >
      >,
    ) => Promise<TResult>,
  ) => Promise<TResult>;
  /**
   * Stream every matching ID in sort order, in batches, without hydrating rows: `scan` for
   * callers that only need IDs (exports, background jobs). On PostgreSQL without a custom
   * `strategy.query` or `strategy.ids` it reads one server-side cursor; otherwise it pages.
   */
  scanIds: <TResult, TContextOverride extends TContext = TContext>(
    args: {
      request?: QueryScanRequest<TField>;
      context?: TContextOverride;
      db?: QueryEngineDb;
      batchSize?: number;
      /** A scan reports an exact total or none; `capped` and `estimated` are rejected. */
      count?: QueryCountMode;
      signal?: AbortSignal;
    },
    consume: (
      batches: AsyncIterable<QueryScanIdsBatch<TRow extends { id: infer TId } ? TId : unknown>>,
    ) => Promise<TResult>,
  ) => Promise<TResult>;
  /** Resolve one scoped, hydrated row by its root id. */
  findById: <
    const TLoad extends ResourceLoad<TWith, THydration> | undefined = undefined,
    TContextOverride extends TContext = TContext,
  >(args: {
    id: TRow extends { id: infer TId } ? TId : unknown;
    context?: TContextOverride;
    db?: QueryEngineDb;
    load?: TLoad;
  }) => Promise<ResourceRowForLoad<
    TDb,
    TSchema,
    TRelations,
    TRoot,
    TWith,
    TRow,
    ResolveResourceLoad<TWith, THydration, "findById", TLoad>
  > | null>;
  /** Resolve ordered IDs with pagination metadata without row hydration. */
  queryIds: <TContextOverride extends TContext = TContext>(args: {
    request?: QueryRequestInput<TField>;
    context?: TContextOverride;
    db?: QueryEngineDb;
    execution?: ResourceQueryExecutionOptions;
  }) => Promise<QueryIdsResponse<TRow extends { id: infer TId } ? TId : unknown>>;
  /**
   * The statement selecting the IDs this request matches, to embed in your own SQL instead of
   * loading the IDs: `where inArray(table.id, resource.idsQuery({ request, context }))`.
   *
   * It applies the scope, filters and search exactly as `queryIds` does, and ignores sorting and
   * pagination. Nothing runs until the statement you embed it in runs. A resource with a custom
   * `strategy.query` or `strategy.ids` throws: the statement could not match what they return.
   */
  idsQuery: <TContextOverride extends TContext = TContext>(args: {
    request?: QueryRequestInput<TField>;
    context?: TContextOverride;
    db?: QueryEngineDb;
    execution?: ResourceQueryExecutionOptions;
  }) => QueryIdsSubquery<
    QueryRootIdSelection<TSchema, TRoot>,
    TRow extends { id: infer TId } ? TId : unknown
  >;
  /**
   * Hydrate rows for a known ordered ID list.
   */
  queryRows: <
    const TLoad extends ResourceLoad<TWith, THydration> | undefined = undefined,
    TContextOverride extends TContext = TContext,
  >(args: {
    request?: QueryRequestInput<TField>;
    ids: Array<TRow extends { id: infer TId } ? TId : unknown>;
    context?: TContextOverride;
    db?: QueryEngineDb;
    execution?: ResourceQueryExecutionOptions;
    load?: TLoad;
  }) => Promise<
    Array<
      ResourceRowForLoad<
        TDb,
        TSchema,
        TRelations,
        TRoot,
        TWith,
        TRow,
        ResolveResourceLoad<TWith, THydration, "query", TLoad>
      >
    >
  >;
  /**
   * Resolve facets independently of the main query pipeline.
   */
  queryFacets: <
    const TFacetKey extends TField = TField,
    TContextOverride extends TContext = TContext,
  >(args: {
    request?: QueryRequestInput<TField>;
    facets: QueryFacetRequest<TFacetKey>[];
    context?: TContextOverride;
    db?: QueryEngineDb;
    execution?: ResourceQueryExecutionOptions;
  }) => Promise<QueryFacetsResponse<TFacetKey>>;
}

/**
 * Any resource, for code that accepts every resource of any engine. Narrow `TContext` to require
 * a context shape.
 */
export type AnyQueryResource<TContext extends GenericObject = any> = QueryResource<
  any,
  any,
  any,
  any,
  any,
  TContext,
  any,
  any,
  any
>;

/**
 * Options accepted by `defineResource(...)`.
 */
export interface DefineResourceOptions<
  TDb extends QueryEngineDb,
  TSchema extends QueryEngineSchema,
  TRelations extends QueryEngineRelations,
  TRoot extends QueryRootKey<TDb, TSchema>,
  TWith extends object | undefined,
  TEngineContext extends GenericObject,
  TContext extends TEngineContext,
  TRow extends GenericObject = QueryResultRowShape<TDb, TSchema, TRelations, TRoot, TWith>,
  THydration extends ResourceHydrationConfig<TWith, ResourceHydrationProfiles<TWith>> | undefined =
    undefined,
> {
  /** Complete relation capability graph used for typing, field paths, and hydration selections. */
  relations?: TWith;
  /** Optional named hydration profiles with operation-specific defaults. */
  hydration?: THydration;
  /**
   * Declarative query behavior.
   */
  query?: ResourceQueryConfig<TDb, TSchema, TRelations, TRoot, TWith, TContext>;
  /**
   * Imperative execution overrides.
   */
  strategy?: ResourceQueryStrategyConfig<TDb, TSchema, TRelations, TRoot, TWith, TContext, TRow>;
}

export type DefineQueryResourceOptions<
  TDb extends QueryEngineDb,
  TSchema extends QueryEngineSchema,
  TRelations extends QueryEngineRelations,
  TRoot extends QueryRootKey<TDb, TSchema>,
  TWith extends object | undefined,
  TEngineContext extends GenericObject,
  TContext extends TEngineContext,
  TRow extends GenericObject = QueryResultRowShape<TDb, TSchema, TRelations, TRoot, TWith>,
  THydration extends ResourceHydrationConfig<TWith, ResourceHydrationProfiles<TWith>> | undefined =
    undefined,
> = DefineResourceOptions<
  TDb,
  TSchema,
  TRelations,
  TRoot,
  TWith,
  TEngineContext,
  TContext,
  TRow,
  THydration
>;

export type QueryScopeHandler<TField extends string, TContext extends GenericObject> = (
  filters: QueryFilterBuilder<TField>,
  context: TContext,
) => QueryFilterInput<TField>;

export interface QueryEngineConfig<
  TDb extends QueryEngineDb = QueryEngineDb,
  TSchema extends QueryEngineSchema = QueryEngineSchema,
  TRelations extends QueryEngineRelations = QueryEngineRelations,
> {
  /**
   * Drizzle database instance containing relational `db.query.*.findMany(...)`.
   */
  db: TDb;
  models?: Record<string, RuntimeModel>;
  /**
   * Drizzle schema object keyed by table name.
   */
  schema: TSchema;
  /**
   * Drizzle relations object created from the same schema.
   */
  relations: TRelations;
  /**
   * Called once for every statement the engine runs, with its stage, request shape, duration and
   * SQL. The SQL keeps its `$1` placeholders: parameter values are never included. An error thrown
   * by the hook is ignored and never reaches the request.
   */
  onQuery?: QueryObserver;
  /**
   * Defaults every resource of this engine starts from: pagination, validation limits, facet
   * behavior and sort nulls. A resource's own `query` settings win, section by section.
   */
  defaults?: QueryEngineDefaultsConfig;
}

/**
 * Factory returned by {@link createQueryEngine}.
 */
export interface QueryEngine<
  TDb extends QueryEngineDb = QueryEngineDb,
  TSchema extends QueryEngineSchema = QueryEngineSchema,
  TRelations extends QueryEngineRelations = QueryEngineRelations,
  TEngineContext extends GenericObject = Record<string, unknown>,
> {
  /**
   * Narrow the shared context type for every resource defined from this engine.
   */
  withContext<TContext extends GenericObject>(): QueryEngine<TDb, TSchema, TRelations, TContext>;

  /**
   * Attach the database every call runs on from now on. For an engine defined before its
   * connection exists, with `db: drizzle.mock({ relations })`: the mock gives the engine its
   * types and builds SQL, and a framework connects the real database at boot (the NestJS module
   * does). A `db` passed to one call still wins. `onQuery` is called next to the engine's own.
   * Every engine `withContext()` derives from the same `createQueryEngine` call shares it.
   */
  connect(db: Omit<TDb, "$client">, options?: { onQuery?: QueryObserver }): void;

  /**
   * Build a typed scope handler that can later be reused in `query.scope`.
   */
  defineScope<
    TRoot extends QueryRootKey<TDb, TSchema>,
    const TRelationsConfig extends QueryRelationsConfig<TRelations, TRoot>,
    TContext extends TEngineContext = TEngineContext,
  >(
    root: TRoot,
    withClause: TRelationsConfig,
    handler: (
      context: TContext,
      filters: QueryFilterBuilder<QueryFieldPath<TSchema, TRelations, TRoot, TRelationsConfig>>,
    ) => QueryFilterInput<QueryFieldPath<TSchema, TRelations, TRoot, TRelationsConfig>>,
  ): QueryScopeHandler<QueryFieldPath<TSchema, TRelations, TRoot, TRelationsConfig>, TContext>;

  /**
   * Overload for defining a scope without relation paths.
   */
  defineScope<
    TRoot extends QueryRootKey<TDb, TSchema>,
    TContext extends TEngineContext = TEngineContext,
  >(
    root: TRoot,
    handler: (
      context: TContext,
      filters: QueryFilterBuilder<QueryFieldPath<TSchema, TRelations, TRoot, undefined>>,
    ) => QueryFilterInput<QueryFieldPath<TSchema, TRelations, TRoot, undefined>>,
  ): QueryScopeHandler<QueryFieldPath<TSchema, TRelations, TRoot, undefined>, TContext>;

  /**
   * Define a resource rooted only in the base table.
   */
  defineResource<
    TRoot extends QueryRootKey<TDb, TSchema>,
    TContext extends TEngineContext = TEngineContext,
    TRow extends GenericObject = QueryResultRowShape<TDb, TSchema, TRelations, TRoot, undefined>,
  >(
    root: TRoot,
    options: DefineResourceOptions<
      TDb,
      TSchema,
      TRelations,
      TRoot,
      undefined,
      TEngineContext,
      TContext,
      TRow
    > & {
      relations?: undefined;
    },
  ): QueryResource<TDb, TSchema, TRelations, TRoot, undefined, TContext, TRow>;

  /**
   * Define a resource with relation-aware field paths.
   */
  defineResource<
    TRoot extends QueryRootKey<TDb, TSchema>,
    const TRelationsConfig extends QueryRelationsConfig<TRelations, TRoot>,
    TContext extends TEngineContext = TEngineContext,
    TRow extends GenericObject = QueryResultRowShape<
      TDb,
      TSchema,
      TRelations,
      TRoot,
      TRelationsConfig
    >,
    const THydration extends
      | ResourceHydrationConfig<TRelationsConfig, ResourceHydrationProfiles<TRelationsConfig>>
      | undefined = undefined,
  >(
    root: TRoot,
    options: DefineResourceOptions<
      TDb,
      TSchema,
      TRelations,
      TRoot,
      TRelationsConfig,
      TEngineContext,
      TContext,
      TRow,
      THydration
    > & {
      relations: TRelationsConfig;
    },
  ): QueryResource<TDb, TSchema, TRelations, TRoot, TRelationsConfig, TContext, TRow, THydration>;

  /**
   * Backwards-compatible alias of {@link defineResource}.
   */
  defineQueryResource: QueryEngine<TDb, TSchema, TRelations, TEngineContext>["defineResource"];

  /**
   * Check every resource defined on this engine against the indexes of its tables.
   * Without `live`, it reads only the Drizzle schema and returns at once.
   */
  checkIndexes: CheckIndexes;
}
