import vine, { VineObject } from "@vinejs/vine";
import type { Infer, InferInput, SchemaTypes } from "@vinejs/vine/types";
import {
  resolveQueryRequestContract,
  type QueryCursorPagination,
  type QueryFacetRequest,
  type QueryFilterCondition,
  type QueryFilterNode,
  type QueryOffsetPagination,
  type QueryPagination,
  type QueryRequest,
  type QueryRequestInput,
  type QueryRequestSchemaOverride,
  type QueryResource,
  type QuerySearchRequest,
  type QuerySortDescriptor,
} from "@drizzle-resource/core";

/**
 * The field paths a resource's requests are typed against (`typeof resource.$infer.request`).
 * `string` for a resource without typed requests: `any`, `AnyResource`, or a plain object.
 */
export type QueryRequestSchemaField<TResource> = 0 extends 1 & TResource
  ? string
  : TResource extends { $infer: { request: { sorting?: Array<{ key: infer TField }> } } }
    ? 0 extends 1 & TField
      ? string
      : [Extract<TField, string>] extends [never]
        ? string
        : Extract<TField, string>
    : string;

/** The payload the schema accepts: every key optional, field paths typed against the resource. */
export interface QueryRequestVineInput<TField extends string = string> {
  pagination?:
    | Partial<QueryOffsetPagination>
    | (Pick<QueryCursorPagination, "mode"> & Partial<Omit<QueryCursorPagination, "mode">>);
  sorting?: QuerySortDescriptor<TField>[];
  filters?: QueryFilterNode<TField>[];
  search?: string | Partial<QuerySearchRequest<TField>>;
  facets?: QueryFacetRequest<TField>[];
}

/**
 * The request a validated payload becomes: every key filled in from the resource defaults, and
 * every field path typed against the resource, so it passes straight to
 * `resource.query({ request })`. Context is left out; pass it to `resource.query({ context })`.
 */
export interface QueryRequestVineOutput<TField extends string = string> {
  pagination: QueryPagination;
  sorting: QuerySortDescriptor<TField>[];
  filters: QueryFilterNode<TField>[];
  search: QuerySearchRequest<TField>;
  facets?: QueryFacetRequest<TField>[];
}

type QueryRequestVineSchemaProperties = {
  pagination: SchemaTypes;
  sorting: SchemaTypes;
  filters: SchemaTypes;
  search: SchemaTypes;
  facets: SchemaTypes;
};

/**
 * A request schema: `TField` types the validated output, `TInputField` the payload a client may
 * send. Widen `TInputField` to `string` for a client whose keys are not typed against the
 * resource, such as a generic table: the schema still refuses unknown fields at runtime.
 *
 * ```ts
 * const schema: QueryRequestVineSchema<QueryRequestSchemaField<typeof orders>, string> =
 *   requestSchema(orders);
 * ```
 */
export type QueryRequestVineSchema<
  TField extends string = string,
  TInputField extends string = TField,
> = VineObject<
  QueryRequestVineSchemaProperties,
  QueryRequestVineInput<TInputField>,
  QueryRequestVineOutput<TField>,
  QueryRequestVineOutput<TField>
>;

export type QueryRequestVineSchemaInput<TSchema extends QueryRequestVineSchema<any>> =
  InferInput<TSchema>;
export type QueryRequestVineSchemaOutput<TSchema extends QueryRequestVineSchema<any>> =
  Infer<TSchema>;

const QUERY_FILTER_OPERATORS = [
  "contains",
  "is",
  "isAnyOf",
  "isNot",
  "gt",
  "gte",
  "lt",
  "lte",
  "between",
  "before",
  "after",
  "isEmpty",
  "isNotEmpty",
] as const satisfies readonly QueryFilterCondition["operator"][];

const QUERY_SORT_DIRECTIONS = ["asc", "desc"] as const;
const QUERY_FACET_MODES = ["exclude-self", "include-self"] as const;
const ENUM_COLUMN_TYPES = new Set(["PgEnumColumn", "PgEnumObjectColumn"]);

type QueryRequestVineResource = Pick<
  QueryResource<any, any, any, any, any, any, any>,
  "key" | "fields" | "queryConfig"
>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function enumFilterValues(
  resource: QueryRequestVineResource,
  filters: Set<string>,
): Map<string, Set<unknown>> {
  const enums = new Map<string, Set<unknown>>();
  for (const key of filters) {
    const column = resource.fields.get(key)?.column as
      | { columnType?: string; enumValues?: readonly string[] }
      | undefined;
    if (column?.enumValues && ENUM_COLUMN_TYPES.has(column.columnType ?? "")) {
      enums.set(key, new Set(column.enumValues));
    }
  }
  return enums;
}

function comparedFilterValues(operator: unknown, value: unknown): unknown[] {
  if (operator === "contains") return [];
  if (operator === "between") return isRecord(value) ? [value.from, value.to] : [];
  return Array.isArray(value) ? value : [value];
}

const enumFilterValueRule = vine.createRule((value, enums: Map<string, Set<unknown>>, field) => {
  const condition = isRecord(field.parent) ? field.parent : undefined;
  const allowed = typeof condition?.key === "string" ? enums.get(condition.key) : undefined;
  if (!allowed) return;

  const valid = comparedFilterValues(condition?.operator, value).every(
    (item) => item === null || item === undefined || allowed.has(item),
  );
  if (!valid) {
    field.report("Filter value is not allowed", "enum", field, { choices: [...allowed] });
  }
});

function filterValueSchema(enums: Map<string, Set<unknown>>): SchemaTypes {
  return vine
    .any()
    .use(enumFilterValueRule(enums))
    .nullable()
    .transform((value): unknown => value);
}

function allowedStringSchema(values: Set<string>, label: string): SchemaTypes {
  return vine.enum(Array.from(values)).meta({ message: `${label} is not allowed` });
}

function strictObjectRule(knownKeys: readonly string[]) {
  const known = new Set(knownKeys);
  return vine.createRule((value, _options, field) => {
    if (!isRecord(value)) return;

    for (const key of Object.keys(value)) {
      if (!known.has(key)) field.report(`Unknown property "${key}"`, "strict", field);
    }
  })();
}

function strictObject<Properties extends Record<string, SchemaTypes>>(properties: Properties) {
  return vine.object(properties).use(strictObjectRule(Object.keys(properties)));
}

function filterNodeSchema({
  filters,
  enums,
  maxDepth,
  depth,
}: {
  filters: Set<string>;
  enums: Map<string, Set<unknown>>;
  maxDepth: number;
  depth: number;
}): SchemaTypes {
  const condition = strictObject({
    type: vine.literal("condition"),
    key: allowedStringSchema(filters, "Filter field"),
    operator: vine.enum(QUERY_FILTER_OPERATORS),
    value: filterValueSchema(enums),
  });

  if (depth >= maxDepth) return condition;

  const group = strictObject({
    type: vine.literal("group"),
    combinator: vine.enum(["and", "or"] as const),
    children: vine.array(filterNodeSchema({ filters, enums, maxDepth, depth: depth + 1 })),
  });

  return vine.union([
    vine.union.if((value) => isRecord(value) && value.type === "condition", condition),
    vine.union.else(group),
  ]);
}

function filterTreeStats(filters: unknown[]) {
  let depth = 0;
  let nodes = 0;
  const stack = filters.map((node) => ({ node, depth: 1 }));

  while (stack.length > 0) {
    const entry = stack.pop();
    if (!entry) continue;

    nodes += 1;
    depth = Math.max(depth, entry.depth);
    if (
      !isRecord(entry.node) ||
      entry.node.type !== "group" ||
      !Array.isArray(entry.node.children)
    ) {
      continue;
    }

    stack.push(...entry.node.children.map((node) => ({ node, depth: entry.depth + 1 })));
  }

  return { depth, nodes };
}

function reportRequestErrors(contract: ReturnType<typeof resolveQueryRequestContract>) {
  return vine.createRule((value, _options, field) => {
    if (!isRecord(value)) return;

    const pagination = isRecord(value.pagination) ? value.pagination : undefined;
    const mode = pagination
      ? inferPaginationMode(pagination, contract.defaults.pagination?.mode ?? "offset")
      : undefined;
    if ((mode === "offset" || mode === "cursor") && !contract.pagination.has(mode)) {
      field.report("Pagination mode is not allowed", "query.pagination.mode", field);
    }

    const filters = Array.isArray(value.filters) ? value.filters : [];
    const stats = filterTreeStats(filters);
    if (stats.nodes > contract.limits.maxFilterNodes) {
      field.report(
        `Filter tree cannot exceed ${contract.limits.maxFilterNodes} nodes`,
        "query.filters.nodes",
        field,
      );
    }
    if (stats.depth > contract.limits.maxFilterDepth) {
      field.report(
        `Filter tree cannot exceed ${contract.limits.maxFilterDepth} levels`,
        "query.filters.depth",
        field,
      );
    }
  });
}

function hasOwnValue(value: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key) && value[key] !== undefined;
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const allowed = new Set(keys);
  return Object.keys(value).every((key) => allowed.has(key));
}

function isFiniteNumberInput(value: unknown): boolean {
  if (typeof value === "number") return Number.isFinite(value);
  return typeof value === "string" && Number.isFinite(Number(value));
}

function normalizeNumberInput(value: unknown): unknown {
  if (typeof value !== "string") return value;

  const normalized = Number(value);
  return Number.isFinite(normalized) ? normalized : value;
}

function isCountMode(value: unknown): value is "none" | "exact" | "capped" | "estimated" {
  return value === "none" || value === "exact" || value === "capped" || value === "estimated";
}

/**
 * Same rule as the engine: an explicit mode wins, then `pageIndex` or `cursor` say which
 * pagination is meant, otherwise the default mode applies. Mixed keys fail the strict schemas.
 */
function inferPaginationMode(
  pagination: Record<string, unknown>,
  defaultMode: "offset" | "cursor",
): unknown {
  if (pagination.mode !== undefined) return pagination.mode;
  if (pagination.pageIndex !== undefined) return "offset";
  if (pagination.cursor !== undefined) return "cursor";
  return defaultMode;
}

function isValidPaginationInput(value: unknown, defaultMode: "offset" | "cursor"): boolean {
  if (!isRecord(value)) return false;

  if (value.mode !== undefined && value.mode !== "offset" && value.mode !== "cursor") return false;
  const mode = inferPaginationMode(value, defaultMode);

  const allowedKeys =
    mode === "cursor"
      ? ["mode", "cursor", "pageSize", "count"]
      : ["mode", "pageIndex", "pageSize", "count"];
  if (!hasOnlyKeys(value, allowedKeys)) return false;
  if (value.pageIndex !== undefined && !isFiniteNumberInput(value.pageIndex)) return false;
  if (value.pageSize !== undefined && !isFiniteNumberInput(value.pageSize)) return false;
  if (value.count !== undefined && !isCountMode(value.count)) return false;
  if (
    mode === "cursor" &&
    value.cursor !== undefined &&
    value.cursor !== null &&
    typeof value.cursor !== "string"
  )
    return false;
  return true;
}

function isValidRequestShape(
  value: Record<string, unknown>,
  defaultMode: "offset" | "cursor",
): boolean {
  if (!hasOnlyKeys(value, ["pagination", "sorting", "filters", "search", "facets"])) return false;

  if (hasOwnValue(value, "pagination") && !isValidPaginationInput(value.pagination, defaultMode)) {
    return false;
  }
  if (hasOwnValue(value, "sorting") && !Array.isArray(value.sorting)) return false;
  if (hasOwnValue(value, "filters") && !Array.isArray(value.filters)) return false;

  if (hasOwnValue(value, "search")) {
    if (typeof value.search !== "string") {
      if (!isRecord(value.search) || !hasOnlyKeys(value.search, ["value", "fields"])) return false;
      // Adonis turns an empty string into `null` (`convertEmptyStringsToNull`): it is an empty search.
      if (
        value.search.value !== undefined &&
        value.search.value !== null &&
        typeof value.search.value !== "string"
      ) {
        return false;
      }
      if (value.search.fields !== undefined && !Array.isArray(value.search.fields)) return false;
    }
  }

  if (hasOwnValue(value, "facets") && !Array.isArray(value.facets)) return false;
  return true;
}

function normalizeRequestDefaults(contract: ReturnType<typeof resolveQueryRequestContract>) {
  return vine.createRule((value, _options, field) => {
    if (!isRecord(value)) return;

    const defaults = contract.defaults.pagination;
    const defaultMode = defaults?.mode ?? "offset";
    if (!isValidRequestShape(value, defaultMode)) {
      for (const key of ["pagination", "sorting", "filters", "search", "facets"]) {
        if (value[key] === null) field.report(`The ${key} field must be defined`, "strict", field);
      }
      return;
    }

    const defaultPageIndex = defaults?.pageIndex ?? 1;
    const defaultPageSize = Math.min(defaults?.pageSize ?? 25, contract.limits.maxPageSize);
    const defaultCount = defaults?.count ?? (defaultMode === "cursor" ? "none" : "exact");
    const paginationInput = isRecord(value.pagination) ? value.pagination : {};
    const mode = hasOwnValue(value, "pagination")
      ? inferPaginationMode(paginationInput, defaultMode)
      : defaultMode;
    const pagination =
      mode === "cursor"
        ? {
            mode: "cursor" as const,
            cursor: typeof paginationInput.cursor === "string" ? paginationInput.cursor : null,
            pageSize: isFiniteNumberInput(paginationInput.pageSize)
              ? normalizeNumberInput(paginationInput.pageSize)
              : defaultPageSize,
            count: isCountMode(paginationInput.count)
              ? paginationInput.count
              : defaultMode === "cursor"
                ? defaultCount
                : "none",
          }
        : {
            mode: "offset" as const,
            pageIndex: isFiniteNumberInput(paginationInput.pageIndex)
              ? normalizeNumberInput(paginationInput.pageIndex)
              : defaultPageIndex,
            pageSize: isFiniteNumberInput(paginationInput.pageSize)
              ? normalizeNumberInput(paginationInput.pageSize)
              : defaultPageSize,
            count: isCountMode(paginationInput.count)
              ? paginationInput.count
              : defaultMode === "offset"
                ? defaultCount
                : "exact",
          };

    const sorting =
      Array.isArray(value.sorting) && value.sorting.length > 0
        ? value.sorting
        : [...(contract.defaults.sorting ?? [])];
    const filters = Array.isArray(value.filters) ? value.filters : [];
    const searchInput =
      typeof value.search === "string"
        ? { value: value.search }
        : isRecord(value.search)
          ? value.search
          : {};
    const search = {
      value: typeof searchInput.value === "string" ? searchInput.value : "",
      // No fields: the engine searches the defaults the caller's `query.access` leaves.
      fields: Array.isArray(searchInput.fields) ? searchInput.fields : [],
    };

    field.mutate(
      {
        pagination,
        sorting,
        filters,
        search,
        ...(Array.isArray(value.facets) ? { facets: value.facets } : {}),
      },
      field,
    );
  });
}

function requestSchemaProperties(
  contract: ReturnType<typeof resolveQueryRequestContract>,
  enums: Map<string, Set<unknown>>,
): QueryRequestVineSchemaProperties {
  const pageSize = vine.number().withoutDecimals().positive().max(contract.limits.maxPageSize);
  const offsetPagination = strictObject({
    mode: vine.literal("offset").optional(),
    pageIndex: (Number.isFinite(contract.limits.maxPageIndex)
      ? vine.number().withoutDecimals().positive().max(contract.limits.maxPageIndex)
      : vine.number().withoutDecimals().positive()
    ).optional(),
    pageSize: pageSize.optional(),
    count: vine.enum(["none", "exact", "capped", "estimated"] as const).optional(),
  });
  const cursorPagination = strictObject({
    mode: vine.literal("cursor").optional(),
    cursor: vine.string().maxLength(contract.limits.maxCursorLength).nullable().optional(),
    pageSize: pageSize.optional(),
    count: vine.enum(["none", "exact", "capped", "estimated"] as const).optional(),
  });
  const filter = vine
    .array(
      filterNodeSchema({
        filters: contract.filters,
        enums,
        maxDepth: contract.limits.maxFilterDepth,
        depth: 1,
      }),
    )
    .maxLength(contract.limits.maxFilterNodes);
  const sorting = vine.array(
    strictObject({
      key: allowedStringSchema(contract.sorting, "Sorting field"),
      dir: vine.enum(QUERY_SORT_DIRECTIONS),
    }),
  );
  const search = vine.union([
    vine.union.if((value) => typeof value === "string", vine.string()),
    vine.union.else(
      strictObject({
        value: vine.string().optional(),
        fields: vine.array(allowedStringSchema(contract.search, "Search field")).optional(),
      }),
    ),
  ]);
  const defaultMode = contract.defaults.pagination?.mode ?? "offset";
  const facets = vine
    .array(
      strictObject({
        key: allowedStringSchema(contract.facets, "Facet field"),
        mode: vine.enum(QUERY_FACET_MODES).optional(),
        search: vine.string().optional(),
        limit: vine
          .number()
          .withoutDecimals()
          .positive()
          .max(contract.limits.maxFacetLimit)
          .optional(),
        cursor: vine.string().nullable().optional(),
        missing: vine.boolean().optional(),
      }),
    )
    .maxLength(contract.limits.maxFacetCount);

  return {
    pagination: vine
      .union([
        vine.union.if(
          (value) => isRecord(value) && inferPaginationMode(value, defaultMode) === "cursor",
          cursorPagination,
        ),
        vine.union.else(offsetPagination),
      ])
      .optional(),
    sorting: sorting.optional(),
    filters: filter.optional(),
    search: search.optional(),
    facets: facets.optional(),
  };
}

/** Build a strict transport schema from a resource's request contract. */
export function requestSchema<TResource extends QueryRequestVineResource>(
  resource: TResource,
  override?: QueryRequestSchemaOverride,
): QueryRequestVineSchema<QueryRequestSchemaField<TResource>>;
export function requestSchema(
  resource: QueryRequestVineResource,
  override?: QueryRequestSchemaOverride,
): QueryRequestVineSchema {
  const contract = resolveQueryRequestContract(resource, override);
  const schema = new VineObject<
    QueryRequestVineSchemaProperties,
    QueryRequestVineInput,
    QueryRequestVineOutput,
    QueryRequestVineOutput
  >(requestSchemaProperties(contract, enumFilterValues(resource, contract.filters)))
    .use(strictObjectRule(["pagination", "sorting", "filters", "search", "facets"]))
    .use(reportRequestErrors(contract)())
    .use(normalizeRequestDefaults(contract)());

  return schema;
}

export type { QueryRequest, QueryRequestInput, QueryRequestSchemaOverride };
