import type { ConfiguredEngine, ModelDefinitions } from "./model-types.js";
import {
  compileProjection,
  hasModelPolicies,
  resolveModels,
  selectedFieldPaths,
  validateModels,
} from "./models.js";
import type { Projection, RuntimeView } from "./models.js";
import { resolveSummarySelection, resolveSummaryShape } from "./summary.js";
import type {
  DefineResourceOptions,
  GenericObject,
  QueryEngine,
  QueryEngineConfig,
  QueryEngineDb,
  QueryFacetsResponse,
  QueryFacetRequest,
  QueryFilterNode,
  QueryPageInfo,
  QueryRequest,
  QueryRequestInput,
  QueryRelationsConfig,
  QueryResultRowShape,
  QueryResponse,
  QueryResource,
  QueryRootKey,
  ResourceQueryExecutionOptions,
  ResourceHydrationConfig,
  ResourceHydrationProfiles,
  ResourceQueryDefaultsConfig,
  QueryScanRequest,
  QueryScanBatch,
  QueryScanIdsBatch,
  QueryCountMode,
  QueryEngineDefaultsConfig,
  QueryFilterBuilder,
  QueryFilterInput,
  QuerySortNulls,
  ResourceFieldAccessRules,
} from "./types.js";
import {
  buildFieldRegistry,
  createQueryResourceUtils,
  isScopeFilterNode,
  markExactCondition,
  mergeScopeFilters,
} from "./sql.js";
import { assertRunnable, connectEngine, defaultDatabase } from "./connection.js";
import { combineObservers } from "./observe.js";
import { QueryFieldAccessError } from "./errors.js";
import type { QueryFieldUse } from "./errors.js";
import { explainCaptured } from "./explain.js";
import type { CapturedStatement, QueryEvent, QueryObserver } from "./observe.js";
import { createQueryFilterBuilder } from "./filters.js";
import { defaultCountCap, defaultFacetSplitRows, defaultQueryValidation } from "./contracts.js";
import { isPostgresDatabase, withScanDatabase } from "./postgres.js";
import { isAboveCap, skippedFacets, withFacetStatus } from "./capped.js";
import { createIndexCheckRegistry, runIndexChecks } from "./index-check.js";
import type { CheckIndexesOptions, IndexCheckTarget } from "./index-check.js";

function toFilterNodes(input: QueryFilterInput): QueryFilterNode[] {
  if (!input) return [];
  return Array.isArray(input) ? input : [input];
}

function normalizeRequest(
  input: QueryRequestInput | undefined,
  defaultSearchFields: readonly string[],
  defaults: ResourceQueryDefaultsConfig | undefined,
  filterBuilder: QueryFilterBuilder<string>,
): QueryRequest {
  const request: QueryRequestInput = input ?? {};
  const rawSearch = request.search;
  const search =
    typeof rawSearch === "string"
      ? { value: rawSearch, fields: [] as string[] }
      : (rawSearch ?? { value: "", fields: [] as string[] });
  const defaultPageIndex = defaults?.pagination?.pageIndex ?? 1;
  const defaultPageSize = defaults?.pagination?.pageSize ?? 25;
  const requested: {
    mode?: "offset" | "cursor";
    cursor?: string | null;
    pageIndex?: number;
    pageSize?: number;
    count?: QueryRequest["pagination"]["count"];
  } = request.pagination ?? {};
  // Without a mode, the keys sent say which pagination is meant; otherwise the default mode applies.
  const requestedMode =
    requested.mode ??
    (requested.cursor !== undefined
      ? "cursor"
      : requested.pageIndex !== undefined
        ? "offset"
        : (defaults?.pagination?.mode ?? "offset"));
  const searchFields = (search.fields?.length ?? 0) > 0 ? search.fields! : defaultSearchFields;
  const defaultCount =
    (defaults?.pagination?.mode ?? "offset") === requestedMode
      ? defaults?.pagination?.count
      : undefined;
  const pageSize = (requested.pageSize ?? 0) > 0 ? requested.pageSize! : defaultPageSize;
  const pagination =
    requestedMode === "cursor"
      ? {
          mode: "cursor" as const,
          cursor: requested.cursor ?? null,
          pageSize,
          count: requested.count ?? defaultCount ?? ("none" as const),
        }
      : {
          mode: "offset" as const,
          pageIndex: (requested.pageIndex ?? 0) > 0 ? requested.pageIndex! : defaultPageIndex,
          pageSize,
          count: requested.count ?? defaultCount ?? ("exact" as const),
        };
  const requestedSorting =
    (request.sorting?.length ?? 0) > 0 ? request.sorting! : [...(defaults?.sorting ?? [])];
  const sorting = !requestedSorting.some(({ key }) => key === "id")
    ? [...requestedSorting, { key: "id", dir: requestedSorting.at(-1)?.dir ?? ("asc" as const) }]
    : requestedSorting;
  const filters =
    typeof request.filters === "function"
      ? toFilterNodes(request.filters(filterBuilder))
      : (request.filters ?? []);

  return {
    ...request,
    context: {},
    pagination,
    sorting,
    filters,
    search: {
      value: typeof search.value === "string" ? search.value : "",
      fields: [...searchFields],
    },
  } as QueryRequest;
}

/** What one request may query: rules from the active view and `query.access`, intersected. */
interface FieldRules {
  /** Only these fields, when set. */
  visible?: ReadonlySet<string>;
  hidden: ReadonlySet<string>;
  filtersDisabled: ReadonlySet<string>;
  sortDisabled: ReadonlySet<string>;
  searchAllowed?: ReadonlySet<string>;
  searchDisabled: ReadonlySet<string>;
  facetsAllowed?: ReadonlySet<string>;
  facetsDisabled: ReadonlySet<string>;
}

type FieldUse = QueryFieldUse;

function allowsField(rules: FieldRules, field: string, use: FieldUse) {
  if (rules.visible && !rules.visible.has(field)) return false;
  if (rules.hidden.has(field)) return false;
  switch (use) {
    case "filter":
      return !rules.filtersDisabled.has(field);
    case "sort":
      return !rules.sortDisabled.has(field);
    case "search":
      return (
        (!rules.searchAllowed || rules.searchAllowed.has(field)) && !rules.searchDisabled.has(field)
      );
    case "facet":
      return (
        (!rules.facetsAllowed || rules.facetsAllowed.has(field)) && !rules.facetsDisabled.has(field)
      );
  }
}

function intersect(left?: ReadonlySet<string>, right?: ReadonlySet<string>) {
  if (!left) return right;
  if (!right) return left;
  return new Set([...left].filter((field) => right.has(field)));
}

function combineRules(rules: FieldRules[]): FieldRules {
  return rules.reduce((left, right) => ({
    visible: intersect(left.visible, right.visible),
    hidden: new Set([...left.hidden, ...right.hidden]),
    filtersDisabled: new Set([...left.filtersDisabled, ...right.filtersDisabled]),
    sortDisabled: new Set([...left.sortDisabled, ...right.sortDisabled]),
    searchAllowed: intersect(left.searchAllowed, right.searchAllowed),
    searchDisabled: new Set([...left.searchDisabled, ...right.searchDisabled]),
    facetsAllowed: intersect(left.facetsAllowed, right.facetsAllowed),
    facetsDisabled: new Set([...left.facetsDisabled, ...right.facetsDisabled]),
  }));
}

/**
 * The field paths a rule list names. A relation path (`customer`, `customer.group`) stands for
 * every known field under it, so `hidden: ["customer"]` hides `customer.name`, `customer.orgId`…
 */
function fieldList(value: unknown, location: string, known: ReadonlySet<string>): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`${location} must be an array of field paths`);
  const fields: string[] = [];
  for (const field of value) {
    const prefix = `${String(field)}.`;
    const nested =
      typeof field === "string" ? [...known].filter((path) => path.startsWith(prefix)) : [];
    // A path can be a field and a relation prefix at once: the rule covers both.
    const own = typeof field === "string" && known.has(field) ? [field] : [];
    if (own.length === 0 && nested.length === 0) {
      throw new Error(`Unknown field "${String(field)}" in ${location}`);
    }
    fields.push(...own, ...nested);
  }
  return fields;
}

function accessRules(
  rules: ResourceFieldAccessRules,
  location: string,
  known: ReadonlySet<string>,
): FieldRules {
  if (!rules || typeof rules !== "object" || Array.isArray(rules)) {
    throw new Error(`${location} must be "selected", { from: "selected" } or a rules object`);
  }
  const optional = (value: unknown, path: string) =>
    value === undefined ? undefined : new Set(fieldList(value, `${location}.${path}`, known));
  return {
    hidden: new Set(fieldList(rules.hidden, `${location}.hidden`, known)),
    filtersDisabled: new Set(
      fieldList(rules.filters?.disabled, `${location}.filters.disabled`, known),
    ),
    sortDisabled: new Set(fieldList(rules.sort?.disabled, `${location}.sort.disabled`, known)),
    searchAllowed: optional(rules.search?.allowed, "search.allowed"),
    searchDisabled: new Set(
      fieldList(rules.search?.disabled, `${location}.search.disabled`, known),
    ),
    facetsAllowed: optional(rules.facets?.allowed, "facets.allowed"),
    facetsDisabled: new Set(
      fieldList(rules.facets?.disabled, `${location}.facets.disabled`, known),
    ),
  };
}

const noRules: FieldRules = {
  hidden: new Set(),
  filtersDisabled: new Set(),
  sortDisabled: new Set(),
  searchDisabled: new Set(),
  facetsDisabled: new Set(),
};

/** Built-in < engine `defaults` < resource `query`, section by section. */
function mergeQueryDefaults(engine: QueryEngineDefaultsConfig | undefined, query: any): any {
  if (!engine) return query;
  const {
    mode,
    pageIndex,
    pageSize,
    count,
    modes,
    countCap,
    maxCount,
  }: NonNullable<QueryEngineDefaultsConfig["pagination"]> = engine.pagination ?? {};
  const defined = (value: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined));
  // `sort.nulls` is merged per field when the resource is defined.
  return {
    ...query,
    pagination: { ...defined({ modes, countCap, maxCount }), ...query?.pagination },
    defaults: {
      ...query?.defaults,
      pagination: {
        ...defined({ mode, pageIndex, pageSize, count }),
        ...query?.defaults?.pagination,
      },
    },
    validation: { ...engine.validation, ...query?.validation },
    facets: { ...defined({ ...engine.facets }), ...query?.facets },
  };
}

function resolveDefaultViews(
  root: unknown,
  option: unknown,
  views: Record<string, RuntimeView>,
  hydration: { defaults?: { query?: string; findById?: string } } | undefined,
): { query?: string; findById?: string } | undefined {
  if (option === undefined) return undefined;
  const name = String(root);
  let resolved: { query?: string; findById?: string };
  if (typeof option === "string") resolved = { query: option, findById: option };
  else if (option && typeof option === "object" && !Array.isArray(option)) {
    const { query, findById, ...rest } = option as Record<string, unknown>;
    const unknown = Object.keys(rest)[0];
    if (unknown !== undefined) {
      throw new Error(`Unknown defaultView operation "${unknown}" for resource "${name}"`);
    }
    resolved = Object.fromEntries(
      Object.entries({ query, findById }).filter(([, view]) => view !== undefined),
    ) as typeof resolved;
  } else {
    throw new Error(
      `defaultView for resource "${name}" must be a view name or { query?, findById? }`,
    );
  }
  for (const operation of ["query", "findById"] as const) {
    const view = resolved[operation];
    if (view === undefined) continue;
    if (typeof view !== "string" || !Object.hasOwn(views, view)) {
      throw new Error(`Unknown default view "${String(view)}" for resource "${name}"`);
    }
    if (hydration?.defaults?.[operation] !== undefined) {
      throw new Error(
        `Resource "${name}" sets both defaultView.${operation} and hydration.defaults.${operation}: keep one`,
      );
    }
  }
  return resolved;
}

/** The scan page after `info`, or `undefined` when the scan is done. */
function nextScanPage(
  current: QueryRequest,
  info: QueryResponse["pageInfo"],
  batchSize: number,
): QueryRequest | undefined {
  if (info.mode === "cursor") {
    if (!info.nextCursor) return undefined;
    if (current.pagination.mode === "cursor" && info.nextCursor === current.pagination.cursor) {
      throw new Error("Scan pagination did not advance");
    }
    return {
      ...current,
      pagination: { mode: "cursor", cursor: info.nextCursor, pageSize: batchSize, count: "none" },
    };
  }
  if (!info.hasNextPage) return undefined;
  return {
    ...current,
    pagination: {
      mode: "offset",
      pageIndex: info.pageIndex + 1,
      pageSize: batchSize,
      count: "none",
    },
  };
}

function isSortNulls(value: unknown): value is QuerySortNulls {
  return value === "first" || value === "last";
}

function assertRequestLimits(
  request: QueryRequest,
  limits: {
    maxPageSize: number;
    maxCursorLength: number;
    maxPageIndex: number;
    maxFilterDepth: number;
    maxFilterNodes: number;
    maxFacetCount: number;
    maxFacetLimit: number;
  },
) {
  if (request.pagination.pageSize > limits.maxPageSize) {
    throw new Error(`Page size cannot exceed ${limits.maxPageSize}`);
  }
  if (request.pagination.mode === "offset" && request.pagination.pageIndex > limits.maxPageIndex) {
    throw new Error(`Page index cannot exceed ${limits.maxPageIndex}`);
  }
  if (
    request.pagination.mode === "cursor" &&
    (request.pagination.cursor?.length ?? 0) > limits.maxCursorLength
  ) {
    throw new Error(`Cursor cannot exceed ${limits.maxCursorLength} characters`);
  }

  let filterNodes = 0;
  const stack = request.filters.map((node) => ({ node, depth: 1 }));
  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    filterNodes += 1;
    if (filterNodes > limits.maxFilterNodes) {
      throw new Error(`Filter tree cannot exceed ${limits.maxFilterNodes} nodes`);
    }
    if (depth > limits.maxFilterDepth) {
      throw new Error(`Filter tree cannot exceed ${limits.maxFilterDepth} levels`);
    }
    if (node.type === "group") {
      stack.push(...node.children.map((child) => ({ node: child, depth: depth + 1 })));
    }
  }

  if ((request.facets?.length ?? 0) > limits.maxFacetCount) {
    throw new Error(`A request cannot contain more than ${limits.maxFacetCount} facets`);
  }
  for (const facet of request.facets ?? []) {
    if ((facet.limit ?? 0) > limits.maxFacetLimit) {
      throw new Error(`Facet limit cannot exceed ${limits.maxFacetLimit}`);
    }
  }
}

/** What each count mode costs, cheapest first: the resource's `pagination.count` is a ceiling. */
const countCost = { none: 0, estimated: 1, capped: 2, exact: 3 } as const;

function assertGuardOptions(root: unknown, query: any) {
  const name = String(root);
  const positive = (value: unknown) =>
    value === undefined || (typeof value === "number" && Number.isSafeInteger(value) && value > 0);
  if (!positive(query?.pagination?.countCap)) {
    throw new Error(`Count cap for resource "${name}" must be a positive safe integer`);
  }
  const maxPageIndex = query?.validation?.maxPageIndex;
  if (maxPageIndex !== undefined && maxPageIndex !== Infinity && !positive(maxPageIndex)) {
    throw new Error(`Max page index for resource "${name}" must be a positive safe integer`);
  }
  const maxCount = query?.pagination?.maxCount ?? "capped";
  if (!Object.hasOwn(countCost, maxCount)) {
    throw new Error(
      `Pagination maxCount for resource "${name}" must be "none", "estimated", "capped" or "exact"`,
    );
  }
  const defaultCount = query?.defaults?.pagination?.count;
  if (
    defaultCount !== undefined &&
    countCost[defaultCount as keyof typeof countCost] >
      countCost[maxCount as keyof typeof countCost]
  ) {
    throw new Error(
      `The default count "${defaultCount}" for resource "${name}" is above its pagination.maxCount "${maxCount}"`,
    );
  }
  const whenCapped = query?.facets?.whenCapped;
  if (whenCapped !== undefined && whenCapped !== "skip" && whenCapped !== "run") {
    throw new Error(`Facets whenCapped for resource "${name}" must be "skip" or "run"`);
  }
  const splitAbove = query?.facets?.splitAbove;
  if (splitAbove !== undefined && !(typeof splitAbove === "number" && splitAbove >= 0)) {
    throw new Error(
      `Facets splitAbove for resource "${name}" must be a number of rows, 0 or more (Infinity never splits)`,
    );
  }
}

function resolveExecutionLimits(
  resourceLimits: Required<ResourceQueryExecutionOptions> & {
    maxCursorLength: number;
    maxPageIndex: number;
    maxFilterDepth: number;
    maxFilterNodes: number;
    maxFacetCount: number;
    maxFacetLimit: number;
  },
  execution?: ResourceQueryExecutionOptions,
) {
  if (execution?.maxPageSize === undefined) return resourceLimits;

  if (!Number.isSafeInteger(execution.maxPageSize) || execution.maxPageSize < 1) {
    throw new Error("Execution max page size must be a positive safe integer");
  }

  return {
    ...resourceLimits,
    maxPageSize: execution.maxPageSize,
  };
}

function assertKnownFields(
  resource: QueryResource<any, any, any, any, any, any, any>,
  request: QueryRequest,
) {
  if (!resource.queryConfig.pagination.modes.has(request.pagination.mode)) {
    throw new Error(
      `Pagination mode "${request.pagination.mode}" is not allowed for resource "${String(resource.key)}"`,
    );
  }
  const invalidSort = request.sorting.find(({ key }) => !resource.fields.has(key));
  if (invalidSort) {
    throw new Error(
      `Unknown sorting field "${invalidSort.key}" for resource "${String(resource.key)}"`,
    );
  }

  const disabledSort = request.sorting.find(({ key }) => !resource.fields.get(key)?.sortable);
  if (disabledSort) {
    throw new Error(
      `Sorting field "${disabledSort.key}" is not allowed for resource "${String(resource.key)}"`,
    );
  }

  for (const field of request.search.fields) {
    if (!resource.queryConfig.search.allowed.has(field as never)) {
      throw new Error(`Unknown search field "${field}" for resource "${String(resource.key)}"`);
    }
  }

  const stack: QueryFilterNode[] = [...request.filters];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === "condition") {
      if (!resource.fields.has(node.key)) {
        throw new Error(
          `Unknown filter field "${node.key}" for resource "${String(resource.key)}"`,
        );
      }
      continue;
    }
    stack.push(...node.children);
  }
}

function resolveQueryStrategy(
  options: DefineResourceOptions<any, any, any, any, any, any, any, any>,
) {
  return options.strategy?.query;
}

function assertHydrationRelations(
  available: Record<string, unknown> | undefined,
  selected: Record<string, unknown>,
  location: string,
) {
  for (const [relation, selection] of Object.entries(selected)) {
    const availableSelection = available?.[relation];

    if (availableSelection === undefined) {
      throw new Error(`Unknown hydration relation "${location}${relation}"`);
    }

    if (selection === true) continue;

    if (!selection || typeof selection !== "object" || Array.isArray(selection)) {
      throw new Error(`Invalid hydration relation "${location}${relation}"`);
    }

    const nested = "with" in selection ? (selection as { with?: unknown }).with : undefined;
    if (nested === undefined) continue;
    if (!nested || typeof nested !== "object" || Array.isArray(nested)) {
      throw new Error(`Invalid hydration relation "${location}${relation}.with"`);
    }

    const availableNested =
      availableSelection && typeof availableSelection === "object" && "with" in availableSelection
        ? ((availableSelection as { with?: Record<string, unknown> }).with ?? undefined)
        : undefined;

    assertHydrationRelations(
      availableNested,
      nested as Record<string, unknown>,
      `${location}${relation}.`,
    );
  }
}

function assertKnownFacetFields(
  resource: QueryResource<any, any, any, any, any, any, any>,
  facets: QueryFacetRequest[],
) {
  for (const facet of facets) {
    if (!resource.queryConfig.facets.allowed.has(facet.key as never)) {
      throw new Error(`Unknown facet field "${facet.key}" for resource "${String(resource.key)}"`);
    }
  }
}

async function executeFacetsForResource(
  options: DefineResourceOptions<any, any, any, any, any, any, any, any>,
  resource: QueryResource<any, any, any, any, any, any, any>,
  utils: ReturnType<typeof createQueryResourceUtils>,
  request: QueryRequest,
  facets: QueryFacetRequest[],
  limits: Parameters<typeof assertRequestLimits>[1],
  context?: unknown,
): Promise<QueryFacetsResponse> {
  assertRequestLimits(request, limits);
  assertKnownFacetFields(resource, facets);

  if (options.strategy?.facets) {
    return withFacetStatus(
      await options.strategy.facets({
        request,
        facets,
        context,
        resource,
        utils,
      }),
    );
  }

  return utils.resolveFacets({
    request,
    facets,
  });
}

/**
 * Create a typed query engine bound to one Drizzle database, schema, and relations graph.
 *
 * The returned engine is the entry point for defining release-ready query resources:
 *
 * ```ts
 * const engine = createQueryEngine({ db, schema, relations }).withContext<{ orgId: string }>()
 *
 * const employees = engine.defineResource('employees', {
 *   relations: {
 *     department: {
 *       with: {
 *         company: true,
 *       },
 *     },
 *   },
 *   query: {
 *     scope: (filters, ctx) => filters.and([filters.is('department.company.country', ctx.orgId)]),
 *   },
 * })
 * ```
 */
export function createQueryEngine<
  TDb extends QueryEngineConfig["db"],
  TSchema extends QueryEngineConfig["schema"],
  TRelations extends QueryEngineConfig["relations"],
  const TModels extends object = {},
>(inputConfig: {
  db: TDb;
  schema: TSchema;
  relations: TRelations;
  /** Called for every statement the engine runs. See `QueryEngineConfig.onQuery`. */
  onQuery?: QueryObserver;
  /** Defaults every resource of this engine starts from. See `QueryEngineConfig.defaults`. */
  defaults?: QueryEngineDefaultsConfig;
  models?: ModelDefinitions<TSchema, TDb> &
    TModels &
    Record<Exclude<keyof TModels, keyof TSchema>, never>;
}): ConfiguredEngine<TDb, TSchema, TRelations, TModels> {
  const config = {
    ...inputConfig,
    models: inputConfig.models
      ? resolveModels(inputConfig.schema, inputConfig.db, inputConfig.models)
      : undefined,
  } as QueryEngineConfig<TDb, TSchema, TRelations>;
  validateModels(config.schema, config.models ?? {}, config.relations);
  // Shared by every engine that `withContext()` derives, so one call checks every resource.
  const indexChecks = createIndexCheckRegistry();
  function buildEngine<TEngineContext extends GenericObject>(): QueryEngine<
    TDb,
    TSchema,
    TRelations,
    TEngineContext
  > {
    function defineScope(root: any, relationsOrHandler: any, maybeHandler?: any) {
      const handler = typeof relationsOrHandler === "function" ? relationsOrHandler : maybeHandler;
      return (filters: any, context: any) => handler(context, filters);
    }

    function defineResource<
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
    function defineResource<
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
    function defineResource(root: any, definition: any): any {
      // Built-in < engine `defaults` < resource `query`, section by section.
      const options = {
        ...definition,
        query: mergeQueryDefaults(inputConfig.defaults, definition.query),
      };
      const relationsClause = options.relations as any;
      const hydrationClause = options.hydration as
        | {
            profiles: Record<string, Record<string, unknown>>;
            defaults?: { query?: string; findById?: string };
          }
        | undefined;

      for (const [profile, profileRelations] of Object.entries(hydrationClause?.profiles ?? {})) {
        assertHydrationRelations(relationsClause, profileRelations, `${profile}.`);
      }
      for (const operation of ["query", "findById"] as const) {
        const profile = hydrationClause?.defaults?.[operation];
        if (profile && !(profile in hydrationClause!.profiles)) {
          throw new Error(
            `Unknown default hydration profile "${profile}" for resource "${String(root)}"`,
          );
        }
      }

      function resolveHydrationRelations(
        operation: "query" | "findById",
        load?: string | Record<string, unknown>,
      ) {
        if (typeof load === "string") {
          const profileRelations = hydrationClause?.profiles[load];
          if (!profileRelations) {
            throw new Error(`Unknown hydration profile "${load}" for resource "${String(root)}"`);
          }
          return profileRelations;
        }

        if (load) {
          assertHydrationRelations(relationsClause, load, "");
          return load;
        }

        const defaultProfile = hydrationClause?.defaults?.[operation];
        return defaultProfile ? hydrationClause!.profiles[defaultProfile] : relationsClause;
      }

      const views = (options.views ?? {}) as Record<string, RuntimeView>;
      const viewProjections = new Map<string, Projection>();
      for (const [name, view] of Object.entries(views)) {
        viewProjections.set(name, compileProjection(config, root, relationsClause, view as any));
      }
      const defaultViews = resolveDefaultViews(
        root,
        definition.defaultView,
        views,
        hydrationClause,
      );
      /** The view a call runs with: its own, else the operation's default unless it loads. */
      function activeView(
        operation: "query" | "findById",
        view: string | undefined,
        load: unknown,
      ): string | undefined {
        return view ?? (load === undefined ? defaultViews?.[operation] : undefined);
      }
      const defaultProjections = new WeakMap<object, Projection | undefined>();
      const emptyRelations = {};
      function resolveProjection(relations: any, view?: string) {
        if (view !== undefined) {
          const projection = viewProjections.get(view);
          if (!projection) throw new Error(`Unknown view "${view}" for resource "${root}"`);
          return projection;
        }
        if (!config.models || !Object.keys(config.models).length) return undefined;
        const key = relations ?? emptyRelations;
        if (defaultProjections.has(key)) return defaultProjections.get(key);
        const projection = hasModelPolicies(config, root, relations)
          ? compileProjection(config, root, relations)
          : undefined;
        defaultProjections.set(key, projection);
        return projection;
      }
      if (options.summary && (options.strategy?.query || options.strategy?.ids)) {
        throw new Error("Summaries require the built-in matching-row strategy");
      }
      resolveProjection(relationsClause);

      const trustedFieldRegistry = buildFieldRegistry(config, root, relationsClause, {
        nonFilterable: options.query?.filters?.disabled,
        nonSortable: options.query?.sort?.disabled,
      });
      const hiddenFields = new Set<string>(options.query?.filters?.hidden ?? []);
      const fieldRegistry = new Map(
        Array.from(trustedFieldRegistry).filter(
          ([field, entry]) =>
            !hiddenFields.has(field) &&
            !config.models?.[entry.tableName]?.private?.includes(field.split(".").at(-1)!),
        ),
      );
      const allFields = Array.from(fieldRegistry.keys()).sort();
      const allowedSearchFields = new Set(
        (options.query?.search?.allowed ?? allFields).filter((field: any) =>
          fieldRegistry.has(field),
        ),
      ) as Set<any>;
      const defaultFields = (
        options.query?.search?.defaults ?? Array.from(allowedSearchFields)
      ).filter((field: any) => allowedSearchFields.has(field));
      const allowedFacetFields = new Set(
        (options.query?.facets?.allowed ?? allFields).filter((field: any) =>
          fieldRegistry.has(field),
        ),
      ) as Set<any>;
      const disabledSortFields = new Set(
        (options.query?.sort?.disabled ?? []).filter((field: any) => fieldRegistry.has(field)),
      ) as Set<any>;
      const hiddenFilterFields = new Set(
        (options.query?.filters?.hidden ?? []).filter((field: any) =>
          trustedFieldRegistry.has(field),
        ),
      ) as Set<any>;
      const disabledFilterFields = new Set(
        (options.query?.filters?.disabled ?? []).filter((field: any) => fieldRegistry.has(field)),
      ) as Set<any>;
      const caseSensitiveFilterFields = new Set(
        (options.query?.filters?.caseSensitive ?? []).filter((field: any) =>
          trustedFieldRegistry.has(field),
        ),
      ) as Set<any>;
      const defaultPaginationMode = options.query?.defaults?.pagination?.mode ?? "offset";
      // A cursor default with no mode list set anywhere means cursor pages only.
      const paginationModes = new Set<"offset" | "cursor">(
        options.query?.pagination?.modes ??
          (defaultPaginationMode === "cursor" ? ["cursor"] : ["offset"]),
      );
      assertGuardOptions(root, options.query);
      if (paginationModes.size === 0) {
        throw new Error(`Resource "${String(root)}" must allow at least one pagination mode`);
      }
      if (!paginationModes.has(defaultPaginationMode)) {
        throw new Error(
          `Default pagination mode "${defaultPaginationMode}" is not allowed for resource "${String(root)}"`,
        );
      }
      if (paginationModes.has("cursor") && !fieldRegistry.get("id")?.sortable) {
        throw new Error(`Cursor pagination requires a visible, sortable root "id" field`);
      }

      const filterBuilder = createQueryFilterBuilder<any>();

      const engineNulls = inputConfig.defaults?.sort?.nulls;
      const resourceNulls = definition.query?.sort?.nulls;
      if (engineNulls !== undefined && !isSortNulls(engineNulls)) {
        throw new Error(`Engine defaults.sort.nulls must be "first" or "last"`);
      }
      if (
        resourceNulls !== undefined &&
        !isSortNulls(resourceNulls) &&
        (!resourceNulls || typeof resourceNulls !== "object" || Array.isArray(resourceNulls))
      ) {
        throw new Error(
          `Sort nulls for resource "${String(root)}" must be "first", "last" or a map of fields`,
        );
      }
      const sortNulls: { default?: QuerySortNulls; fields: Record<string, QuerySortNulls> } = {
        ...((isSortNulls(resourceNulls) ? resourceNulls : engineNulls) === undefined
          ? {}
          : { default: isSortNulls(resourceNulls) ? resourceNulls : engineNulls }),
        fields: {},
      };
      if (resourceNulls && typeof resourceNulls === "object") {
        for (const [field, nulls] of Object.entries(resourceNulls)) {
          if (!trustedFieldRegistry.has(field)) {
            throw new Error(`Unknown sort nulls field "${field}" for resource "${String(root)}"`);
          }
          if (nulls === undefined) continue;
          if (!isSortNulls(nulls)) {
            throw new Error(
              `Sort nulls for "${field}" on resource "${String(root)}" must be "first" or "last"`,
            );
          }
          sortNulls.fields[field] = nulls;
        }
      }

      // Every path a field rule may name: the trusted registry plus the fields `filters.disabled`
      // removes from it.
      const knownRuleFields = new Set<string>([
        ...trustedFieldRegistry.keys(),
        ...((options.query?.filters?.disabled ?? []) as string[]),
      ]);
      function selectedRules(name: string, include: unknown, exclude: unknown): FieldRules {
        const location = `view "${name}" queryable`;
        const visible = new Set(
          selectedFieldPaths(config, root, views[name]!).filter((field) =>
            knownRuleFields.has(field),
          ),
        );
        for (const field of fieldList(include, `${location}.include`, knownRuleFields))
          visible.add(field);
        for (const field of fieldList(exclude, `${location}.exclude`, knownRuleFields))
          visible.delete(field);
        return { ...noRules, visible };
      }
      /** Each view's `queryable`, and what `access` applies for `{ view }`, compiled once. */
      const viewRules = new Map<string, { queryable?: FieldRules; access: FieldRules }>();
      for (const [name, view] of Object.entries(views)) {
        const queryable = view.queryable as any;
        let compiled: FieldRules | undefined;
        if (queryable === undefined) compiled = undefined;
        else if (queryable === "selected") compiled = selectedRules(name, undefined, undefined);
        else if (queryable && typeof queryable === "object" && "from" in queryable) {
          if (queryable.from !== "selected") {
            throw new Error(`View "${name}" queryable.from must be "selected"`);
          }
          compiled = selectedRules(name, queryable.include, queryable.exclude);
        } else {
          compiled = accessRules(queryable, `view "${name}" queryable`, knownRuleFields);
        }
        viewRules.set(name, {
          queryable: compiled,
          access: compiled ?? selectedRules(name, undefined, undefined),
        });
      }
      /** The rules of one request: the active view's `queryable`, then `query.access(context)`. */
      function requestRules(context: unknown, view: string | undefined): FieldRules | undefined {
        const rules: FieldRules[] = [];
        const fromView = view === undefined ? undefined : viewRules.get(view)?.queryable;
        if (fromView) rules.push(fromView);
        const access = options.query?.access?.(context);
        if (access !== undefined && access !== null) {
          if (typeof access !== "object" || Array.isArray(access)) {
            throw new Error(
              `query.access for resource "${String(root)}" must return { view }, a rules object, null or undefined`,
            );
          }
          if ("view" in access) {
            const compiled = viewRules.get(access.view);
            if (!compiled) {
              throw new Error(
                `Unknown view "${String(access.view)}" returned by query.access for resource "${String(root)}"`,
              );
            }
            rules.push(compiled.access);
          } else {
            rules.push(accessRules(access, "query.access", knownRuleFields));
          }
        }
        return rules.length > 0 ? combineRules(rules) : undefined;
      }

      const indexCheckTarget: IndexCheckTarget = {
        key: String(root),
        table: config.schema[root] as IndexCheckTarget["table"],
        schema: config.schema as Record<string, unknown>,
        get db() {
          return defaultDatabase(config);
        },
        fields: fieldRegistry,
        trustedFields: trustedFieldRegistry,
        scope: options.query?.scope,
        sortDefaults: options.query?.sort?.defaults ?? [],
        sortNulls,
        search: {
          explicit: options.query?.search?.allowed !== undefined,
          allowed: Array.from(allowedSearchFields),
          defaults: defaultFields as string[],
        },
        facets: {
          explicit: options.query?.facets?.allowed !== undefined,
          allowed: Array.from(allowedFacetFields),
        },
        caseSensitive: caseSensitiveFilterFields,
        defaultPagination: options.query?.defaults?.pagination,
        customQuery: Boolean(options.strategy?.query || options.strategy?.ids),
        customFacets: Boolean(options.strategy?.facets),
        queryPage: (db, context) => {
          const defaults = options.query?.defaults?.pagination;
          const pageSize = defaults?.pageSize ?? 25;
          return (resource as any).queryIds({
            request: {
              pagination:
                defaults?.mode === "cursor"
                  ? { mode: "cursor", cursor: null, pageSize, count: "none" }
                  : { mode: "offset", pageIndex: 1, pageSize, count: "none" },
              filters: [],
              search: { value: "", fields: [] },
              sorting: [],
            },
            context,
            db,
          });
        },
      };

      let trustedResource: QueryResource<any, any, any, any, any, any, any, any>;
      let summaryShape: ReturnType<typeof resolveSummaryShape> | undefined;
      const resource = {
        $infer: undefined as never,
        key: root,
        schema: config.schema,
        relationGraph: config.relations,
        relations: relationsClause,
        hydration: hydrationClause,
        defaultViews,
        views: options.views,
        models: config.models,
        getSummaryShape() {
          if (!options.summary) return undefined;
          return (summaryShape ??= resolveSummaryShape(
            resolveSummarySelection(
              config.schema[root],
              config.models?.[root],
              options.summary,
              config.db,
            ),
          ));
        },
        fields: fieldRegistry,
        checkIndexes: (checkOptions?: CheckIndexesOptions) =>
          runIndexChecks([indexCheckTarget], checkOptions),
        queryConfig: {
          search: {
            allowed: allowedSearchFields,
            defaults: defaultFields as any[],
          },
          sort: {
            disabled: disabledSortFields,
            nulls: sortNulls,
          },
          filters: {
            hidden: hiddenFilterFields,
            disabled: disabledFilterFields,
            caseSensitive: caseSensitiveFilterFields,
          },
          facets: {
            allowed: allowedFacetFields,
            whenCapped: options.query?.facets?.whenCapped ?? "run",
            splitAbove: options.query?.facets?.splitAbove ?? defaultFacetSplitRows,
          },
          pagination: {
            modes: paginationModes,
            countCap: options.query?.pagination?.countCap ?? defaultCountCap,
            maxCount: options.query?.pagination?.maxCount ?? "capped",
          },
          defaults: {
            pagination: options.query?.defaults?.pagination,
            sorting: options.query?.sort?.defaults,
          },
          validation: {
            maxPageSize:
              options.query?.validation?.maxPageSize ?? defaultQueryValidation.maxPageSize,
            maxCursorLength:
              options.query?.validation?.maxCursorLength ?? defaultQueryValidation.maxCursorLength,
            maxPageIndex:
              options.query?.validation?.maxPageIndex ?? defaultQueryValidation.maxPageIndex,
            maxFilterDepth:
              options.query?.validation?.maxFilterDepth ?? defaultQueryValidation.maxFilterDepth,
            maxFilterNodes:
              options.query?.validation?.maxFilterNodes ?? defaultQueryValidation.maxFilterNodes,
            maxFacetCount:
              options.query?.validation?.maxFacetCount ?? defaultQueryValidation.maxFacetCount,
            maxFacetLimit:
              options.query?.validation?.maxFacetLimit ?? defaultQueryValidation.maxFacetLimit,
          },
        },
        querySummary: async ({
          request,
          context,
          db,
          execution,
        }: {
          request?: QueryRequestInput;
          context?: any;
          db?: QueryEngineDb;
          execution?: ResourceQueryExecutionOptions;
        }) => {
          if (!options.summary) throw new Error(`No summary defined for resource "${root}"`);
          const normalizedRequest = prepareRequest(request, context, {
            execution,
            view: activeView("query", undefined, undefined),
          });
          const utils = createQueryResourceUtils(config, { resource: trustedResource, db });
          return (
            await utils.executeSummaryQuery({
              request: normalizedRequest,
              summary: options.summary,
            })
          ).summary;
        },
        query: async ({
          request,
          context,
          db,
          execution,
          load,
          view,
          summary,
        }: {
          view?: string;
          summary?: boolean;
          request?: QueryRequestInput;
          context?: any;
          db?: QueryEngineDb;
          execution?: ResourceQueryExecutionOptions;
          load?: string | Record<string, unknown>;
        }): Promise<any> => executeQuery({ request, context, db, execution, load, view, summary }),
        explain: async ({
          request,
          context,
          db,
          execution,
          analyze = false,
          summary,
        }: {
          request?: QueryRequestInput;
          context?: any;
          db?: QueryEngineDb;
          execution?: ResourceQueryExecutionOptions;
          analyze?: boolean;
          summary?: boolean;
        }) => {
          const database = db ?? defaultDatabase(config);
          assertRunnable(database);
          if (!isPostgresDatabase(database)) {
            throw new Error(
              "explain() needs a PostgreSQL database: it runs EXPLAIN on the statements the engine builds",
            );
          }
          if (options.strategy?.query || options.strategy?.ids) {
            throw new Error(
              `explain() cannot explain resource "${String(root)}": its ${options.strategy.query ? "strategy.query" : "strategy.ids"} runs your own statements`,
            );
          }
          const prepared = prepareRequest(request, context, {
            execution,
            view: activeView("query", undefined, undefined),
          });
          const captured: CapturedStatement[] = [];
          const planning: QueryEvent[] = [];
          const notes: string[] = [];
          if (options.strategy?.facets && (prepared.facets?.length ?? 0) > 0) {
            notes.push("facets come from strategy.facets, which explain() does not run");
          }
          if (
            resource.queryConfig.facets.whenCapped === "skip" &&
            (prepared.facets?.length ?? 0) > 0 &&
            (prepared.pagination.count === "capped" || prepared.pagination.count === "estimated")
          ) {
            notes.push(
              `facets.whenCapped is "skip": the facets above are skipped when the count passes ${resource.queryConfig.pagination.countCap.toLocaleString("en-US")}`,
            );
          }
          await executeQuery({
            request,
            context,
            db,
            execution,
            summary: summary && Boolean(options.summary),
            prepared,
            dry: {
              capture: captured,
              tap: (event) => {
                planning.push(event);
              },
            },
          });
          return explainCaptured({
            resource: String(root),
            database,
            request: prepared,
            captured,
            skipsFacetsAboveCap:
              (prepared.facets?.length ?? 0) > 0 &&
              resource.queryConfig.facets.whenCapped === "skip" &&
              (prepared.pagination.count === "capped" || prepared.pagination.count === "estimated"),
            planning,
            analyze,
            countCap: resource.queryConfig.pagination.countCap,
            facetSplitAbove: resource.queryConfig.facets.splitAbove,
            allowsCursor: paginationModes.has("cursor"),
            relationSorts: prepared.sorting
              .filter(({ key }) => (resource.fields.get(key)?.relationPath.length ?? 0) > 0)
              .map(({ key }) => key),
            ignoreFilter: isScopeFilterNode,
            notes,
          });
        },
        scan: executeScan,
        scanIds: executeScanIds,
        findById: async ({
          id,
          context,
          db,
          load,
          view,
        }: {
          view?: string;
          id: unknown;
          context?: any;
          db?: QueryEngineDb;
          load?: string | Record<string, unknown>;
        }): Promise<any> => {
          const pagination = paginationModes.has("offset")
            ? { mode: "offset" as const, pageIndex: 1, pageSize: 1, count: "none" as const }
            : { mode: "cursor" as const, cursor: null, pageSize: 1, count: "none" as const };
          const response = await executeQuery({
            request: {
              pagination,
              sorting: [{ key: "id", dir: "asc" }],
              // An ID is compared as stored: a text primary key keeps its index.
              filters: [
                markExactCondition({ type: "condition", key: "id", operator: "is", value: id }),
              ],
              search: { value: "", fields: [] },
            },
            context,
            db,
            load,
            view,
            operation: "findById",
            trustedInput: true,
          });

          return response.rows[0] ?? null;
        },
        queryIds: async ({
          request,
          context,
          db,
          execution,
        }: {
          request?: QueryRequestInput;
          context?: any;
          db?: QueryEngineDb;
          execution?: ResourceQueryExecutionOptions;
        }): Promise<any> => {
          const normalizedRequest = prepareRequest(request, context, {
            execution,
            view: activeView("query", undefined, undefined),
          });
          const utils = createQueryResourceUtils(config, {
            resource: trustedResource,
            db,
          });
          return executeIds(normalizedRequest, context, utils);
        },
        idsQuery: ({
          request,
          context,
          db,
          execution,
        }: {
          request?: QueryRequestInput;
          context?: any;
          db?: QueryEngineDb;
          execution?: ResourceQueryExecutionOptions;
        }): any => {
          if (options.strategy?.query || options.strategy?.ids) {
            throw new Error(
              `Resource "${String(root)}" has a custom query or ids strategy: idsQuery cannot match what it returns`,
            );
          }
          const normalizedRequest = prepareRequest(request, context, {
            execution,
            view: activeView("query", undefined, undefined),
          });
          const utils = createQueryResourceUtils(config, {
            resource: trustedResource,
            db,
          });
          return utils.buildIdsQuery(normalizedRequest);
        },
        queryRows: async ({
          request,
          ids,
          context,
          db,
          execution,
          load,
          view,
        }: {
          view?: string;
          request?: QueryRequestInput;
          ids: unknown[];
          context?: any;
          db?: QueryEngineDb;
          execution?: ResourceQueryExecutionOptions;
          load?: string | Record<string, unknown>;
        }): Promise<any> => {
          if (view !== undefined && load !== undefined)
            throw new Error("Use either view or load, not both");
          const active = activeView("query", view, load);
          const normalizedRequest = prepareRequest(request, context, { execution, view: active });
          const hydrationRelations = resolveHydrationRelations("query", load);
          const utils = createQueryResourceUtils(config, {
            resource: trustedResource,
            db,
          });
          return executeRows(
            normalizedRequest,
            ids,
            context,
            utils,
            hydrationRelations,
            resolveProjection(hydrationRelations, active),
          );
        },
        queryFacets: async ({
          request,
          facets,
          context,
          db,
          execution,
        }: {
          request?: QueryRequestInput;
          facets: QueryFacetRequest[];
          context?: any;
          db?: QueryEngineDb;
          execution?: ResourceQueryExecutionOptions;
        }): Promise<any> => {
          const normalizedRequest = prepareRequest(request, context, {
            execution,
            view: activeView("query", undefined, undefined),
            facets,
          });
          const limits = resolveExecutionLimits(resource.queryConfig.validation, execution);
          const utils = createQueryResourceUtils(config, {
            resource: trustedResource,
            db,
          });
          return executeFacetsForResource(
            options,
            resource as QueryResource<any, any, any, any, any, any, any>,
            utils,
            normalizedRequest,
            facets,
            limits,
            context,
          );
        },
      } as unknown as QueryResource<any, any, any, any, any, any, any, any>;

      indexChecks.add(resource, indexCheckTarget);

      trustedResource = {
        ...resource,
        fields: trustedFieldRegistry,
      };

      async function executeScan<TResult>(
        args: {
          request?: QueryScanRequest;
          context?: any;
          db?: QueryEngineDb;
          batchSize?: number;
          count?: QueryCountMode;
          signal?: AbortSignal;
          view?: string;
          load?: string | Record<string, unknown>;
        },
        consume: (batches: AsyncIterable<QueryScanBatch<GenericObject>>) => Promise<TResult>,
      ): Promise<TResult> {
        if (args.view !== undefined && args.load !== undefined)
          throw new Error("Use either view or load, not both");
        const { batchSize, count } = scanOptions(args);
        args.signal?.throwIfAborted();
        const active = activeView("query", args.view, args.load);
        const request = prepareScanRequest(args, batchSize, count, active);
        const hydrationRelations = resolveHydrationRelations("query", args.load);
        const projection = resolveProjection(hydrationRelations, active);
        const scanDatabase = args.db ?? defaultDatabase(config);
        assertRunnable(scanDatabase);
        return withScanDatabase(scanDatabase, async (database) => {
          const utils = createQueryResourceUtils(config, {
            resource: trustedResource,
            db: database,
          });
          if (isPostgresDatabase(database) && !options.strategy?.query && !options.strategy?.ids) {
            return utils.scanIds(
              { request, count, batchSize, signal: args.signal },
              async (batches) => {
                async function* hydrate() {
                  for await (const batch of batches) {
                    args.signal?.throwIfAborted();
                    const rows = await executeRows(
                      request,
                      batch.ids,
                      args.context,
                      utils,
                      hydrationRelations,
                      projection,
                    );
                    args.signal?.throwIfAborted();
                    yield {
                      rows,
                      ...(batch.totalRows === undefined ? {} : { totalRows: batch.totalRows }),
                    };
                  }
                }
                const pages = hydrate();
                try {
                  const result = await consume(pages);
                  args.signal?.throwIfAborted();
                  return result;
                } finally {
                  await pages.return();
                }
              },
            );
          }
          async function* paginate() {
            let current = request;
            let totalRows: number | undefined;
            while (true) {
              args.signal?.throwIfAborted();
              let response: QueryResponse<any>;
              if (options.strategy?.query) {
                response = await options.strategy.query({
                  request: current,
                  context: args.context,
                  resource,
                  utils,
                  relations: hydrationRelations,
                });
              } else {
                const { ids, pageInfo } = await executeIds(current, args.context, utils);
                response = {
                  rows: ids.length
                    ? await executeRows(
                        current,
                        ids,
                        args.context,
                        utils,
                        hydrationRelations,
                        projection,
                      )
                    : [],
                  pageInfo,
                };
              }
              if (options.strategy?.query && projection)
                response.rows = response.rows.map((row) => projection.project(row));
              args.signal?.throwIfAborted();
              if (response.pageInfo.rowCount !== null) totalRows = response.pageInfo.rowCount;
              if (!response.rows.length) return;
              yield { rows: response.rows, ...(totalRows === undefined ? {} : { totalRows }) };
              const next = nextScanPage(current, response.pageInfo, batchSize);
              if (!next) return;
              current = next;
            }
          }
          const pages = paginate();
          try {
            const result = await consume(pages);
            args.signal?.throwIfAborted();
            return result;
          } finally {
            await pages.return();
          }
        });
      }

      function prepareScanRequest(
        args: { request?: QueryScanRequest; context?: any },
        batchSize: number,
        count: "none" | "exact",
        view: string | undefined,
      ) {
        return prepareRequest(
          {
            filters: args.request?.filters,
            sorting: args.request?.sorting,
            search: args.request?.search,
            pagination: paginationModes.has("cursor")
              ? { mode: "cursor", cursor: null, pageSize: batchSize, count }
              : { mode: "offset", pageIndex: 1, pageSize: batchSize, count },
          },
          args.context,
          { execution: { maxPageSize: batchSize }, keepCount: true, view },
        );
      }

      function scanOptions(args: { batchSize?: number; count?: QueryCountMode }) {
        const batchSize = args.batchSize ?? 1000;
        if (!Number.isSafeInteger(batchSize) || batchSize < 1) {
          throw new Error("Scan batch size must be a positive safe integer");
        }
        const count = args.count ?? "none";
        if (count !== "none" && count !== "exact") {
          throw new Error(`A scan reports an exact total or none, not "${count}"`);
        }
        return { batchSize, count };
      }

      async function executeScanIds<TResult>(
        args: {
          request?: QueryScanRequest;
          context?: any;
          db?: QueryEngineDb;
          batchSize?: number;
          count?: QueryCountMode;
          signal?: AbortSignal;
        },
        consume: (batches: AsyncIterable<QueryScanIdsBatch>) => Promise<TResult>,
      ): Promise<TResult> {
        const { batchSize, count } = scanOptions(args);
        args.signal?.throwIfAborted();
        const request = prepareScanRequest(
          args,
          batchSize,
          count,
          activeView("query", undefined, undefined),
        );
        const scanDatabase = args.db ?? defaultDatabase(config);
        assertRunnable(scanDatabase);
        async function run(pages: AsyncGenerator<QueryScanIdsBatch>) {
          try {
            const result = await consume(pages);
            args.signal?.throwIfAborted();
            return result;
          } finally {
            await pages.return(undefined);
          }
        }
        return withScanDatabase(scanDatabase, async (database) => {
          const utils = createQueryResourceUtils(config, {
            resource: trustedResource,
            db: database,
          });
          if (isPostgresDatabase(database) && !options.strategy?.query && !options.strategy?.ids) {
            return utils.scanIds(
              { request, count, batchSize, signal: args.signal },
              async (batches) => {
                async function* guarded() {
                  for await (const batch of batches) {
                    args.signal?.throwIfAborted();
                    yield batch;
                  }
                }
                return run(guarded());
              },
            );
          }
          const hydrationRelations = options.strategy?.query
            ? resolveHydrationRelations("query", undefined)
            : undefined;
          async function* paginate(): AsyncGenerator<QueryScanIdsBatch> {
            let current = request;
            let totalRows: number | undefined;
            while (true) {
              args.signal?.throwIfAborted();
              let ids: unknown[];
              let pageInfo: QueryPageInfo;
              if (options.strategy?.query) {
                const response = await options.strategy.query({
                  request: current,
                  context: args.context,
                  resource,
                  utils,
                  relations: hydrationRelations,
                });
                ids = response.rows.map((row: any) => {
                  if (!row || typeof row !== "object" || !("id" in row)) {
                    throw new Error(
                      `Resource "${String(root)}" strategy.query returned a row without an "id" field for scanIds`,
                    );
                  }
                  return row.id;
                });
                pageInfo = response.pageInfo;
              } else {
                const page = await executeIds(current, args.context, utils);
                ids = page.ids;
                pageInfo = page.pageInfo;
              }
              args.signal?.throwIfAborted();
              if (pageInfo.rowCount !== null) totalRows = pageInfo.rowCount;
              if (!ids.length) return;
              yield { ids, ...(totalRows === undefined ? {} : { totalRows }) };
              const next = nextScanPage(current, pageInfo, batchSize);
              if (!next) return;
              current = next;
            }
          }
          return run(paginate());
        });
      }

      async function executeQuery({
        request,
        context,
        db,
        execution,
        load,
        view,
        summary,
        operation = "query",
        trustedInput = false,
        prepared,
        dry,
      }: {
        view?: string;
        summary?: boolean;
        request?: QueryRequestInput;
        /** An already normalized request, so a caller that needed it does not prepare twice. */
        prepared?: QueryRequest;
        /** Capture the statements instead of running them, as `explain` does. */
        dry?: { capture: CapturedStatement[]; tap: QueryObserver };
        context?: any;
        db?: QueryEngineDb;
        execution?: ResourceQueryExecutionOptions;
        load?: string | Record<string, unknown>;
        operation?: "query" | "findById";
        trustedInput?: boolean;
      }) {
        if (view !== undefined && load !== undefined)
          throw new Error("Use either view or load, not both");
        const active = activeView(operation, view, load);
        const normalizedRequest =
          prepared ?? prepareRequest(request, context, { execution, trustedInput, view: active });
        const limits = resolveExecutionLimits(resource.queryConfig.validation, execution);
        const hydrationRelations = resolveHydrationRelations(operation, load);
        const utils = createQueryResourceUtils(config, {
          resource: trustedResource,
          db,
          ...(dry ? { capture: dry.capture, tap: dry.tap } : {}),
        });
        const projection = resolveProjection(hydrationRelations, active);
        if (summary && !options.summary)
          throw new Error(`No summary defined for resource "${root}"`);
        const aggregate = summary
          ? await utils.executeSummaryQuery({
              request: normalizedRequest,
              summary: options.summary,
              includeCount: normalizedRequest.pagination.count === "exact",
            })
          : undefined;
        const customQueryStrategy = resolveQueryStrategy(options);
        let response: QueryResponse<any>;

        if (customQueryStrategy) {
          const custom = await customQueryStrategy({
            request: normalizedRequest,
            context,
            resource,
            utils,
            relations: hydrationRelations,
          });
          response = custom.facets
            ? { ...custom, facets: withFacetStatus({ facets: custom.facets }).facets }
            : (custom as QueryResponse<any>);
          if (projection) response.rows = response.rows.map((row) => projection.project(row));
        } else if (!options.strategy?.ids && !options.strategy?.rows && !options.strategy?.facets) {
          response = await utils.executeHydratedPage({
            request: normalizedRequest,
            relations: hydrationRelations,
            projection,
            rowCount: aggregate?.rowCount,
          });
        } else {
          const idsResponse = await executeIds(
            normalizedRequest,
            context,
            utils,
            aggregate?.rowCount,
          );
          const rows =
            idsResponse.ids.length > 0
              ? await executeRows(
                  normalizedRequest,
                  idsResponse.ids,
                  context,
                  utils,
                  hydrationRelations,
                  projection,
                )
              : [];

          response = {
            rows,
            pageInfo: idsResponse.pageInfo,
          };
        }

        if (aggregate) {
          Object.assign(response, { summary: aggregate.summary });
        }

        if (
          !normalizedRequest.facets ||
          normalizedRequest.facets.length === 0 ||
          response.facets !== undefined ||
          // a dry run never calls a strategy: its statements are the user's own
          (dry && options.strategy?.facets)
        ) {
          return response;
        }

        if (
          resource.queryConfig.facets.whenCapped === "skip" &&
          isAboveCap(response.pageInfo, resource.queryConfig.pagination.countCap)
        ) {
          return { ...response, facets: skippedFacets(normalizedRequest.facets) };
        }

        const facetsResponse = await executeFacetsForResource(
          options,
          resource as QueryResource<any, any, any, any, any, any, any>,
          utils,
          normalizedRequest,
          normalizedRequest.facets,
          limits,
          context,
        );

        return {
          ...response,
          facets: facetsResponse.facets,
        };
      }

      function prepareRequest(
        request: QueryRequestInput | undefined,
        context: any,
        executionOptions: {
          execution?: ResourceQueryExecutionOptions;
          trustedInput?: boolean;
          /** A scan is the server's own call: its exact total is never lowered. */
          keepCount?: boolean;
          /** The view the call runs with: its `queryable` narrows what the request may name. */
          view?: string;
          /** Facets requested next to the request (`queryFacets`), checked like its own. */
          facets?: QueryFacetRequest[];
        } = {},
      ) {
        // `findById` builds its own request: only the scope applies to it.
        const rules = executionOptions.trustedInput
          ? undefined
          : requestRules(context, executionOptions.view);
        // A search without fields reads the defaults the rules leave, never a field they hide.
        const searchDefaults = rules
          ? (defaultFields as string[]).filter((field) => allowsField(rules, field, "search"))
          : (defaultFields as string[]);
        const normalized = normalizeRequest(
          request,
          searchDefaults,
          {
            pagination: options.query?.defaults?.pagination,
            sorting: options.query?.sort?.defaults,
          },
          filterBuilder,
        );
        const ceiling = resource.queryConfig.pagination.maxCount;
        const normalizedRequest =
          !executionOptions.keepCount && countCost[normalized.pagination.count] > countCost[ceiling]
            ? { ...normalized, pagination: { ...normalized.pagination, count: ceiling } }
            : normalized;

        const limits = resolveExecutionLimits(
          resource.queryConfig.validation,
          executionOptions.execution,
        );

        assertRequestLimits(normalizedRequest, limits);

        const inputResource = executionOptions.trustedInput ? trustedResource : resource;

        const suppliedSorting = request?.sorting?.length
          ? request.sorting
          : (options.query?.sort?.defaults ?? []);
        // The normalizer's ID tie-breaker is internal; explicit client ID sorts remain public input.
        const internalId = !suppliedSorting.some(({ key }: { key: string }) => key === "id");
        const validationRequest =
          !inputResource.fields.has("id") && internalId
            ? {
                ...normalizedRequest,
                sorting: normalizedRequest.sorting.filter(({ key }) => key !== "id"),
              }
            : normalizedRequest;
        assertKnownFields(inputResource, validationRequest);
        assertKnownFacetFields(inputResource, normalizedRequest.facets ?? []);
        if (rules) {
          assertFieldRules(
            rules,
            internalId
              ? normalizedRequest.sorting.filter(({ key }) => key !== "id")
              : normalizedRequest.sorting,
            normalizedRequest,
            [...(normalizedRequest.facets ?? []), ...(executionOptions.facets ?? [])],
          );
        }

        const scopedRequest = {
          ...normalizedRequest,
          filters: mergeScopeFilters(
            options.query?.scope?.(filterBuilder, context),
            normalizedRequest.filters,
          ),
        };

        assertRequestLimits(scopedRequest, limits);
        assertKnownFields(trustedResource, scopedRequest);
        return scopedRequest;
      }

      function assertFieldRules(
        rules: FieldRules,
        sorting: QueryRequest["sorting"],
        request: QueryRequest,
        facets: QueryFacetRequest[],
      ) {
        const name = String(root);
        for (const { key } of sorting) {
          if (!allowsField(rules, key, "sort")) throw new QueryFieldAccessError(name, key, "sort");
        }
        const stack: QueryFilterNode[] = [...request.filters];
        while (stack.length > 0) {
          const node = stack.pop()!;
          if (node.type === "group") {
            stack.push(...node.children);
          } else if (!allowsField(rules, node.key, "filter")) {
            throw new QueryFieldAccessError(name, node.key, "filter");
          }
        }
        for (const field of request.search.fields) {
          if (!allowsField(rules, field, "search")) {
            throw new QueryFieldAccessError(name, field, "search");
          }
        }
        for (const facet of facets) {
          if (!allowsField(rules, facet.key, "facet")) {
            throw new QueryFieldAccessError(name, facet.key, "facet");
          }
        }
      }

      async function executeIds(
        request: QueryRequest,
        context: any,
        utils: ReturnType<typeof createQueryResourceUtils>,
        rowCount?: number,
      ) {
        if (options.strategy?.ids) {
          return options.strategy.ids({
            request,
            context,
            resource,
            utils,
          });
        }

        return utils.executeIdsQuery({ request, rowCount });
      }

      async function executeRows(
        request: QueryRequest,
        ids: unknown[],
        context: any,
        utils: ReturnType<typeof createQueryResourceUtils>,
        hydrationRelations: Record<string, unknown> | undefined,
        projection?: Projection,
      ) {
        if (options.strategy?.rows) {
          const rows = await options.strategy.rows({
            request,
            ids,
            context,
            resource,
            utils,
            relations: hydrationRelations,
          });
          return projection ? rows.map((row: any) => projection.project(row)) : rows;
        }

        return utils.executeRowsQuery({ ids, request, relations: hydrationRelations, projection });
      }

      return resource;
    }

    function defineQueryResource(root: any, options: any): any {
      return defineResource(root, options);
    }

    return {
      withContext<TContext extends GenericObject>() {
        return buildEngine<TContext>();
      },
      connect(db: QueryEngineDb, connectOptions: { onQuery?: QueryObserver } = {}) {
        connectEngine(config, db);
        // Each connect replaces the extra hook of the one before: a second app on the same engine
        // (one per test, say) never keeps the first one's hook.
        const extra = connectOptions.onQuery;
        const own = inputConfig.onQuery;
        config.onQuery = own && extra ? combineObservers([own, extra]) : (extra ?? own);
      },
      checkIndexes: (checkOptions?: CheckIndexesOptions) =>
        runIndexChecks(indexChecks.targets(), checkOptions),
      defineScope,
      defineResource,
      defineQueryResource,
    } as QueryEngine<TDb, TSchema, TRelations, TEngineContext>;
  }

  return buildEngine<Record<string, unknown>>() as unknown as ConfiguredEngine<
    TDb,
    TSchema,
    TRelations,
    TModels
  >;
}
