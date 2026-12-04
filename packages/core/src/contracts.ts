import type {
  QueryRequestContract,
  QueryRequestSchemaOverride,
  QueryResource,
  ResourceQueryDefaultsConfig,
  ResourceQueryValidationConfig,
} from "./types.js";

/** Rows a `capped` count reads when a resource does not set `pagination.countCap`. */
export const defaultCountCap = 10_000;

/**
 * Matches up to which the page of a search sorts every match it found through the trigram indexes.
 * Above it the page walks the sort index instead and stops after one page. Measured on 1M rows:
 * the indexed page sorts 10,000 matches in 33 ms; with 1M matches it takes 0.5 to 1 s, where the
 * sort index finds a page in under 5 ms.
 */
export const indexedSearchPageRows = 10_000;

/**
 * Rows the search probe counts up to. The page only needs to know whether more than
 * `indexedSearchPageRows` match; a capped count (or an estimated one, which falls back to it) needs
 * the cap, which can be higher.
 */
export function probeLimit(count: string, countCap: number) {
  const capped = count === "capped" || count === "estimated";
  return (capped ? Math.max(countCap, indexedSearchPageRows) : indexedSearchPageRows) + 1;
}

/**
 * Estimated rows the facets read above which each facet runs as its own statement instead of
 * sharing one `GROUPING SETS` statement (`query.facets.splitAbove`).
 */
export const defaultFacetSplitRows = 100_000;

export const defaultQueryValidation: Required<ResourceQueryValidationConfig> = {
  maxPageSize: 100,
  maxCursorLength: 2048,
  maxPageIndex: Infinity,
  maxFilterDepth: 5,
  maxFilterNodes: 50,
  maxFacetCount: 10,
  maxFacetLimit: 50,
};

function resolveLimits(
  resourceLimits: Required<ResourceQueryValidationConfig>,
  override?: ResourceQueryValidationConfig,
): Required<ResourceQueryValidationConfig> {
  return {
    maxPageSize: Math.min(resourceLimits.maxPageSize, override?.maxPageSize ?? Infinity),
    maxCursorLength: Math.min(
      resourceLimits.maxCursorLength,
      override?.maxCursorLength ?? Infinity,
    ),
    maxPageIndex: Math.min(resourceLimits.maxPageIndex, override?.maxPageIndex ?? Infinity),
    maxFilterDepth: Math.min(resourceLimits.maxFilterDepth, override?.maxFilterDepth ?? Infinity),
    maxFilterNodes: Math.min(resourceLimits.maxFilterNodes, override?.maxFilterNodes ?? Infinity),
    maxFacetCount: Math.min(resourceLimits.maxFacetCount, override?.maxFacetCount ?? Infinity),
    maxFacetLimit: Math.min(resourceLimits.maxFacetLimit, override?.maxFacetLimit ?? Infinity),
  };
}

function restrict<T extends string>(base: Iterable<T>, allowed?: readonly string[]): Set<T> {
  const baseSet = new Set(base);
  return allowed === undefined
    ? baseSet
    : new Set(allowed.filter((field): field is T => baseSet.has(field as T)));
}

function mergeDefaults(
  defaults: ResourceQueryDefaultsConfig,
  override?: ResourceQueryDefaultsConfig,
): ResourceQueryDefaultsConfig {
  return {
    ...defaults,
    ...override,
    pagination: {
      ...defaults.pagination,
      ...override?.pagination,
    },
    sorting: override?.sorting ?? defaults.sorting,
  };
}

/** Resolve the validator-facing contract for a resource without widening its policy. */
export function resolveQueryRequestContract(
  resource: Pick<
    QueryResource<any, any, any, any, any, any, any>,
    "key" | "fields" | "queryConfig"
  >,
  override?: QueryRequestSchemaOverride,
): QueryRequestContract {
  const filters = restrict(resource.fields.keys(), override?.allow?.filters);
  const sorting = restrict(
    Array.from(resource.fields.values())
      .filter((entry) => entry.sortable)
      .map((entry) => entry.path),
    override?.allow?.sorting,
  );
  const search = restrict(resource.queryConfig.search.allowed, override?.allow?.search);
  const facets = restrict(resource.queryConfig.facets.allowed, override?.allow?.facets);
  const pagination = restrict(resource.queryConfig.pagination.modes, override?.allow?.pagination);
  const defaults = mergeDefaults(resource.queryConfig.defaults, override?.defaults);

  for (const descriptor of defaults.sorting ?? []) {
    if (!sorting.has(descriptor.key)) {
      throw new Error(
        `Default sorting field "${descriptor.key}" is not allowed for resource "${String(resource.key)}"`,
      );
    }
  }
  const defaultPaginationMode = defaults.pagination?.mode ?? "offset";
  if (!pagination.has(defaultPaginationMode)) {
    throw new Error(
      `Default pagination mode "${defaultPaginationMode}" is not allowed for resource "${String(resource.key)}"`,
    );
  }

  return {
    filters,
    sorting,
    search,
    facets,
    pagination,
    defaults,
    limits: resolveLimits(resource.queryConfig.validation, override?.limits),
  };
}
