import { getColumns } from "drizzle-orm";
import { createSelectSchema } from "drizzle-orm/valibot";
import * as v from "valibot";
import type {
  QueryFacetRequest,
  QueryFilterNode,
  QueryPagination,
  QuerySearchRequest,
  QuerySortDescriptor,
} from "@drizzle-resource/core";

export type QueryValibotIntegrationConfig = { readonly package: "valibot" };

export const queryValibotIntegration: QueryValibotIntegrationConfig = { package: "valibot" };

type ResourceRow<TResource> = TResource extends { $infer: { query: infer TRow } }
  ? Extract<TRow, Record<string, unknown>>
  : never;

type ResourceProfileKey<TResource> = TResource extends {
  $infer: { profiles: infer TProfiles };
}
  ? Extract<keyof TProfiles, string>
  : never;

type ResourceProfileRow<TResource, TProfile extends PropertyKey> = TResource extends {
  $infer: { profiles: infer TProfiles };
}
  ? TProfile extends keyof TProfiles
    ? Extract<TProfiles[TProfile], Record<string, unknown>>
    : never
  : never;

interface QuerySchemaResponse<TRow> {
  rows: TRow[];
  pageInfo: (
    | { mode: "offset"; pageIndex: number; pageSize: number; hasNextPage: boolean }
    | { mode: "cursor"; pageSize: number; nextCursor: string | null }
  ) &
    (
      | { count: "none"; rowCount: null }
      | { count: "exact"; rowCount: number }
      | { count: "capped"; rowCount: number; exact: boolean }
      | { count: "estimated"; rowCount: number }
    );
  facets?: Array<{
    key: string;
    options: Array<{ value: unknown; count: number }>;
    nextCursor?: string | null;
    total?: number;
    missing?: number;
    status?: "ok" | "skipped";
    reason?: "above-cap";
  }>;
}

type RelationKey<TRow extends Record<string, unknown>> = {
  [TKey in keyof TRow]-?: NonNullable<TRow[TKey]> extends
    | readonly unknown[]
    | Record<string, unknown>
    ? TKey
    : never;
}[keyof TRow];

type ColumnKey<TRow extends Record<string, unknown>> = Exclude<keyof TRow, RelationKey<TRow>>;

type RelationRow<TValue> =
  NonNullable<TValue> extends readonly (infer TItem)[]
    ? Extract<TItem, Record<string, unknown>>
    : Extract<NonNullable<TValue>, Record<string, unknown>>;

type SchemaFor<TOutput> = v.BaseSchema<unknown, TOutput, v.BaseIssue<unknown>>;

type OverrideOutput<TSchema> =
  TSchema extends v.BaseSchema<unknown, infer TOutput, v.BaseIssue<unknown>> ? TOutput : never;

type OverrideColumns<TRow extends Record<string, unknown>, TColumns> = [TColumns] extends [never]
  ? TRow
  : TColumns extends object
    ? Omit<TRow, keyof TColumns> & {
        [TKey in keyof TColumns & keyof TRow]: TColumns[TKey] extends (
          schema: SchemaFor<TRow[TKey]>,
        ) => infer TSchema
          ? OverrideOutput<TSchema>
          : TRow[TKey];
      }
    : TRow;

type OverrideRelation<TValue, TOverride> =
  NonNullable<TValue> extends readonly unknown[]
    ? Array<OverrideRow<RelationRow<TValue>, TOverride>>
    : OverrideRow<RelationRow<TValue>, TOverride> | Extract<TValue, null | undefined>;

type OverrideRelations<TRow extends Record<string, unknown>, TRowOverride> = TRowOverride extends {
  relations?: infer TRelations;
}
  ? TRelations extends object
    ? Omit<
        OverrideColumns<TRow, TRowOverride extends { columns?: infer TColumns } ? TColumns : never>,
        keyof TRelations
      > & {
        [TKey in keyof TRelations & keyof TRow]: OverrideRelation<TRow[TKey], TRelations[TKey]>;
      }
    : OverrideColumns<TRow, TRowOverride extends { columns?: infer TColumns } ? TColumns : never>
  : OverrideColumns<TRow, TRowOverride extends { columns?: infer TColumns } ? TColumns : never>;

type OverrideRow<TRow extends Record<string, unknown>, TRowOverride> = [TRowOverride] extends [
  undefined,
]
  ? TRow
  : OverrideRelations<TRow, TRowOverride>;

export interface QueryResponseSchemaOverride<
  TRow extends Record<string, unknown> = Record<string, unknown>,
> {
  columns?: {
    [TKey in ColumnKey<TRow>]?: (schema: SchemaFor<TRow[TKey]>) => v.GenericSchema;
  };
  relations?: {
    [TKey in RelationKey<TRow>]?: QueryResponseSchemaOverride<RelationRow<TRow[TKey]>>;
  };
}

interface QueryRequestSchemaOverride {
  defaults?: {
    pagination?: {
      mode?: "offset" | "cursor";
      pageIndex?: number;
      pageSize?: number;
      count?: "none" | "exact" | "capped" | "estimated";
    };
    sorting?: readonly any[];
  };
  limits?: Partial<ReturnType<typeof defaultLimits>>;
  allow?: {
    filters?: readonly string[];
    sorting?: readonly string[];
    search?: readonly string[];
    facets?: readonly string[];
    pagination?: readonly ("offset" | "cursor")[];
  };
}

const defaultLimits = () => ({
  maxPageSize: 100,
  maxCursorLength: 2048,
  maxPageIndex: Infinity,
  maxFilterDepth: 5,
  maxFilterNodes: 50,
  maxFacetCount: 10,
  maxFacetLimit: 50,
});

function resolveQueryRequestContract(resource: any, override?: QueryRequestSchemaOverride) {
  const restrict = (base: Iterable<string>, allow?: readonly string[]) => {
    const fields = new Set(base);
    return allow === undefined ? fields : new Set(allow.filter((field) => fields.has(field)));
  };
  const defaults = {
    ...resource.queryConfig.defaults,
    ...override?.defaults,
    pagination: {
      ...resource.queryConfig.defaults.pagination,
      ...override?.defaults?.pagination,
    },
    sorting: override?.defaults?.sorting ?? resource.queryConfig.defaults.sorting,
  };
  const contract = {
    filters: restrict(resource.fields.keys(), override?.allow?.filters),
    sorting: restrict(
      Array.from(resource.fields.values())
        .filter((entry: any) => entry.sortable)
        .map((entry: any) => entry.path),
      override?.allow?.sorting,
    ),
    search: restrict(resource.queryConfig.search.allowed, override?.allow?.search),
    facets: restrict(resource.queryConfig.facets.allowed, override?.allow?.facets),
    pagination: restrict(resource.queryConfig.pagination.modes, override?.allow?.pagination),
    defaults,
    limits: Object.fromEntries(
      Object.entries(defaultLimits()).map(([key, fallback]) => [
        key,
        Math.min(
          resource.queryConfig.validation?.[key] ?? fallback,
          override?.limits?.[key as keyof typeof override.limits] ?? Infinity,
        ),
      ]),
    ) as ReturnType<typeof defaultLimits>,
  };

  for (const descriptor of contract.defaults.sorting ?? []) {
    if (!contract.sorting.has(descriptor.key)) {
      throw new Error(
        `Default sorting field "${descriptor.key}" is not allowed for resource "${String(resource.key)}"`,
      );
    }
  }
  const defaultPaginationMode = contract.defaults.pagination?.mode ?? "offset";
  if (!contract.pagination.has(defaultPaginationMode)) {
    throw new Error(
      `Default pagination mode "${defaultPaginationMode}" is not allowed for resource "${String(resource.key)}"`,
    );
  }
  return contract;
}

function allowedString(values: Set<string>, label: string) {
  return v.pipe(
    v.string(),
    v.check((value) => values.has(value), `${label} is not allowed`),
  );
}

const ENUM_COLUMN_TYPES = new Set(["PgEnumColumn", "PgEnumObjectColumn"]);

function enumFilterValues(resource: any, filters: Set<string>) {
  const enums = new Map<string, Set<unknown>>();
  for (const key of filters) {
    const column = resource.fields.get(key)?.column;
    if (column?.enumValues && ENUM_COLUMN_TYPES.has(column.columnType)) {
      enums.set(key, new Set(column.enumValues));
    }
  }
  return enums;
}

function hasAllowedEnumValues(
  condition: { key?: unknown; operator?: unknown; value?: unknown },
  enums: Map<string, Set<unknown>>,
) {
  const allowed = typeof condition.key === "string" ? enums.get(condition.key) : undefined;
  if (!allowed || condition.operator === "contains") return true;
  const { value } = condition;
  const values =
    condition.operator === "between"
      ? typeof value === "object" && value !== null && !Array.isArray(value)
        ? [(value as { from?: unknown }).from, (value as { to?: unknown }).to]
        : []
      : Array.isArray(value)
        ? value
        : [value];
  return values.every((item) => item === null || item === undefined || allowed.has(item));
}

function hasAllowedFilterDepth(filters: any[], maxDepth: number) {
  const stack = filters.map((filter) => ({ filter, depth: 1 }));
  while (stack.length > 0) {
    const { filter, depth } = stack.pop()!;
    if (depth > maxDepth) return false;
    if (filter.type === "group") {
      stack.push(...filter.children.map((child: any) => ({ filter: child, depth: depth + 1 })));
    }
  }
  return true;
}

function responseRowSchema(
  resource: any,
  tableName: string,
  withClause: Record<string, unknown> | undefined,
  override?: QueryResponseSchemaOverride,
  view?: { select: Record<string, any> },
): any {
  const table = resource.schema[tableName];
  if (!table) throw new Error(`Unknown table "${tableName}" in resource response schema`);
  const base = createSelectSchema(table, override?.columns) as any;
  const entries = { ...base.entries } as Record<string, any>;
  const model = resource.models?.[tableName];
  const relations = resource.relationGraph[tableName]?.relations ?? {};
  for (const key of Object.keys(entries)) {
    if (
      model?.private?.includes(key) ||
      (view ? view.select[key] !== true : model?.hidden?.includes(key))
    )
      delete entries[key];
  }
  for (const [key, selection] of Object.entries(view?.select ?? {})) {
    if (model?.private?.includes(key))
      throw new Error(`Cannot select private field "${tableName}.${key}"`);
    if (selection !== true || !model?.virtual?.[key]) continue;
    const field = model.virtual[key];
    const overridden = (override?.columns as any)?.[key];
    let validator;
    switch (field.kind) {
      case "text":
        validator = v.string();
        break;
      case "number":
        validator = v.number();
        break;
      case "boolean":
        validator = v.boolean();
        break;
      case "timestamp":
        validator = v.date();
        break;
      default:
        if (!overridden)
          throw new Error(
            `Provide a response schema override for scalar virtual "${tableName}.${key}"`,
          );
        validator = v.unknown();
    }
    if (field.nullable) validator = v.nullable(validator);
    if (typeof overridden === "function") validator = overridden(validator);
    entries[key] = validator;
  }
  const selectedRelations = view
    ? Object.fromEntries(Object.entries(view.select).filter(([key]) => key in relations))
    : (withClause ?? {});
  for (const [relationName, selection] of Object.entries(selectedRelations)) {
    const relation = relations[relationName];
    if (!relation) throw new Error(`Unknown relation "${relationName}" on table "${tableName}"`);
    const nestedWith = view ? undefined : (selection as any)?.with;
    const nestedView =
      view && selection !== true ? (selection as { select: Record<string, any> }) : undefined;
    const nested = responseRowSchema(
      resource,
      relation.targetTableName,
      nestedWith,
      override?.relations?.[relationName],
      nestedView,
    );
    entries[relationName] =
      relation.relationType === "many"
        ? v.array(nested)
        : relation.optional === false
          ? nested
          : v.nullable(nested);
  }
  return v.object(entries);
}

function responseRelations(resource: any, load?: string) {
  if (load) {
    const profile = resource.hydration?.profiles?.[load];
    if (!profile) {
      throw new Error(`Unknown hydration profile "${load}" for resource "${String(resource.key)}"`);
    }
    return profile;
  }

  const defaultProfile = resource.hydration?.defaults?.query;
  return defaultProfile ? resource.hydration.profiles[defaultProfile] : resource.relations;
}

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

/**
 * The request a parsed schema returns: every key filled in from the resource defaults, and every
 * field path typed against the resource, so it passes straight to `resource.query({ request })`.
 * Context is left out; pass it to `resource.query({ context })` on the server.
 */
export interface QueryRequestSchemaOutput<TField extends string = string> {
  pagination: QueryPagination;
  sorting: QuerySortDescriptor<TField>[];
  filters: QueryFilterNode<TField>[];
  search: QuerySearchRequest<TField>;
  facets?: QueryFacetRequest<TField>[];
}

/** Build a strict transport schema from a resource's request contract. */
export function requestSchema<TResource>(
  resource: TResource,
  override?: QueryRequestSchemaOverride,
): v.GenericSchema<unknown, QueryRequestSchemaOutput<QueryRequestSchemaField<TResource>>>;
export function requestSchema(
  resource: any,
  override?: QueryRequestSchemaOverride,
): v.GenericSchema<unknown, QueryRequestSchemaOutput> {
  const contract = resolveQueryRequestContract(resource, override);
  const enums = enumFilterValues(resource, contract.filters);
  const filter: any = v.lazy(() =>
    v.pipe(
      v.variant("type", [
        v.strictObject({
          type: v.literal("condition"),
          key: allowedString(contract.filters, "Filter field"),
          operator: v.picklist([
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
          ]),
          value: v.unknown(),
        }),
        v.strictObject({
          type: v.literal("group"),
          combinator: v.picklist(["and", "or"]),
          children: v.array(filter),
        }),
      ]),
      v.rawCheck(({ dataset, addIssue }) => {
        const node = dataset.value as Record<string, unknown>;
        if (node.type !== "condition" || hasAllowedEnumValues(node, enums)) return;
        addIssue({
          message: "Filter value is not allowed",
          path: [{ type: "object", origin: "value", input: node, key: "value", value: node.value }],
        });
      }),
    ),
  );
  const defaultPageIndex = contract.defaults.pagination?.pageIndex ?? 1;
  const defaultPageSize = contract.defaults.pagination?.pageSize ?? 25;
  const defaultMode = contract.defaults.pagination?.mode ?? "offset";
  const defaultCount =
    contract.defaults.pagination?.count ?? (defaultMode === "cursor" ? "none" : "exact");
  const defaultSorting = [...(contract.defaults.sorting ?? [])];
  const defaultSearchFields = [...resource.queryConfig.search.defaults].filter((field) =>
    contract.search.has(field),
  );

  const pageSize = v.pipe(
    v.number(),
    v.integer(),
    v.minValue(1),
    v.maxValue(contract.limits.maxPageSize),
  );
  const offsetPagination = v.strictObject({
    mode: v.literal("offset"),
    pageIndex: v.optional(
      Number.isFinite(contract.limits.maxPageIndex)
        ? v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(contract.limits.maxPageIndex))
        : v.pipe(v.number(), v.integer(), v.minValue(1)),
      defaultPageIndex,
    ),
    pageSize: v.optional(pageSize, defaultPageSize),
    count: v.optional(
      v.picklist(["none", "exact", "capped", "estimated"]),
      defaultMode === "offset" ? defaultCount : "exact",
    ),
  });
  const cursorPagination = v.strictObject({
    mode: v.literal("cursor"),
    cursor: v.optional(
      v.nullable(v.pipe(v.string(), v.maxLength(contract.limits.maxCursorLength))),
      null,
    ),
    pageSize: v.optional(pageSize, defaultPageSize),
    count: v.optional(
      v.picklist(["none", "exact", "capped", "estimated"]),
      defaultMode === "cursor" ? defaultCount : "none",
    ),
  });
  // Same rule as the engine: an explicit mode wins, then `pageIndex` or `cursor` say which
  // pagination is meant, otherwise the default mode applies. Mixed keys fail the strict schemas.
  const inferPaginationMode = (input: unknown) => {
    if (typeof input !== "object" || input === null || Array.isArray(input)) return input;
    const record = input as Record<string, unknown>;
    if (record.mode !== undefined) return input;
    const mode =
      record.pageIndex !== undefined
        ? "offset"
        : record.cursor !== undefined
          ? "cursor"
          : defaultMode;
    return { ...record, mode };
  };
  const paginationDefault =
    defaultMode === "cursor"
      ? { mode: "cursor" as const, cursor: null, pageSize: defaultPageSize, count: defaultCount }
      : {
          mode: "offset" as const,
          pageIndex: defaultPageIndex,
          pageSize: defaultPageSize,
          count: defaultCount,
        };

  // Defaults fill every key at runtime; valibot keeps them optional in the inferred type.
  return v.strictObject({
    pagination: v.optional(
      v.pipe(
        v.unknown(),
        v.transform(inferPaginationMode),
        v.union([offsetPagination, cursorPagination]),
        v.check(
          (pagination) => contract.pagination.has(pagination.mode),
          "Pagination mode is not allowed",
        ),
      ),
      paginationDefault,
    ),
    sorting: v.optional(
      v.pipe(
        v.array(
          v.strictObject({
            key: allowedString(contract.sorting, "Sorting field"),
            dir: v.picklist(["asc", "desc"]),
          }),
        ),
        v.transform((value) => (value.length > 0 ? value : defaultSorting)),
      ),
      defaultSorting,
    ),
    filters: v.optional(
      v.pipe(
        v.array(filter),
        v.maxLength(contract.limits.maxFilterNodes),
        v.check(
          (value) => hasAllowedFilterDepth(value, contract.limits.maxFilterDepth),
          `Filter tree cannot exceed ${contract.limits.maxFilterDepth} levels`,
        ),
      ),
      [],
    ),
    search: v.optional(
      v.pipe(
        v.unknown(),
        v.transform((input) => (typeof input === "string" ? { value: input } : input)),
        v.strictObject({
          value: v.optional(v.string(), ""),
          fields: v.optional(
            v.pipe(
              v.array(allowedString(contract.search, "Search field")),
              v.transform((value) => (value.length > 0 ? value : defaultSearchFields)),
            ),
            defaultSearchFields,
          ),
        }),
      ),
      { value: "", fields: defaultSearchFields },
    ),
    facets: v.optional(
      v.pipe(
        v.array(
          v.strictObject({
            key: allowedString(contract.facets, "Facet field"),
            mode: v.optional(v.picklist(["exclude-self", "include-self"])),
            search: v.optional(v.string()),
            limit: v.optional(
              v.pipe(
                v.number(),
                v.integer(),
                v.minValue(1),
                v.maxValue(contract.limits.maxFacetLimit),
              ),
            ),
            cursor: v.optional(v.nullable(v.string())),
            missing: v.optional(v.boolean()),
          }),
        ),
        v.maxLength(contract.limits.maxFacetCount),
      ),
    ),
  }) as unknown as v.GenericSchema<unknown, QueryRequestSchemaOutput>;
}

function summaryResponseSchema(resource: any): any {
  const fields = resource.getSummaryShape?.();
  if (!fields) throw new Error("No summary defined for this resource");
  const entries: Record<string, any> = {};
  for (const [name, field] of Object.entries(fields) as Array<[string, any]>) {
    let validator;
    if (field.kind === "column") {
      const key = Object.entries(getColumns(field.column.table)).find(
        ([, column]) => column === field.column,
      )?.[0];
      if (!key) throw new Error(`Unknown summary column for "${name}"`);
      validator = (createSelectSchema(field.column.table) as any).entries[key];
    } else {
      switch (field.kind) {
        case "number":
          validator = v.number();
          break;
        case "string":
          validator = v.string();
          break;
        case "boolean":
          validator = v.boolean();
          break;
        case "date":
          validator = v.date();
          break;
        default:
          throw new Error(`Unknown summary value kind for "${name}"`);
      }
    }
    entries[name] = field.nullable ? v.nullable(validator) : validator;
  }
  return v.object(entries);
}

interface ResourceWithViews {
  $infer: {
    query: Record<string, unknown>;
    views: Record<string, Record<string, unknown>>;
    summary: Record<string, unknown>;
  };
}

type SummaryOption<R extends ResourceWithViews> = keyof R["$infer"]["summary"] extends never
  ? never
  : boolean | v.GenericSchema<R["$infer"]["summary"]>;

/** Build a response schema from Drizzle select schemas and the resource relation tree. */
export function responseSchema<
  R extends ResourceWithViews,
  const N extends Extract<keyof R["$infer"]["views"], string>,
  const O extends QueryResponseSchemaOverride<R["$infer"]["views"][N]>,
  const S extends SummaryOption<R> | undefined = undefined,
>(
  resource: R,
  options: { view: N; summary?: S; override: O },
): v.GenericSchema<
  QuerySchemaResponse<OverrideRow<R["$infer"]["views"][N], O>> &
    (S extends false | undefined ? {} : { summary: R["$infer"]["summary"] })
>;
export function responseSchema<
  R extends ResourceWithViews,
  const N extends Extract<keyof R["$infer"]["views"], string>,
  const S extends SummaryOption<R> | undefined = undefined,
>(
  resource: R,
  options: { view: N; summary?: S },
): v.GenericSchema<
  QuerySchemaResponse<R["$infer"]["views"][N]> &
    (S extends false | undefined ? {} : { summary: R["$infer"]["summary"] })
>;
export function responseSchema<
  R extends ResourceWithViews,
  const O extends QueryResponseSchemaOverride<R["$infer"]["query"]>,
  const S extends SummaryOption<R>,
>(
  resource: R,
  options: { summary: S; override: O },
): v.GenericSchema<
  QuerySchemaResponse<OverrideRow<R["$infer"]["query"], O>> &
    (S extends false ? {} : { summary: R["$infer"]["summary"] })
>;
export function responseSchema<R extends ResourceWithViews, const S extends SummaryOption<R>>(
  resource: R,
  options: { summary: S },
): v.GenericSchema<
  QuerySchemaResponse<R["$infer"]["query"]> &
    (S extends false ? {} : { summary: R["$infer"]["summary"] })
>;
export function responseSchema<
  TResource extends {
    key: string;
    relations?: Record<string, unknown>;
    $infer: { query: Record<string, unknown>; profiles: Record<string, Record<string, unknown>> };
  },
  const TProfile extends ResourceProfileKey<TResource>,
  const TOverride extends QueryResponseSchemaOverride<ResourceProfileRow<TResource, TProfile>>,
>(
  resource: TResource,
  options: {
    load: TProfile;
    override: QueryResponseSchemaOverride<ResourceProfileRow<TResource, TProfile>> & TOverride;
  },
): v.GenericSchema<
  QuerySchemaResponse<OverrideRow<ResourceProfileRow<TResource, TProfile>, TOverride>>
>;
export function responseSchema<
  TResource extends {
    key: string;
    relations?: Record<string, unknown>;
    $infer: { query: Record<string, unknown>; profiles: Record<string, Record<string, unknown>> };
  },
  const TProfile extends ResourceProfileKey<TResource>,
>(
  resource: TResource,
  options: { load: TProfile },
): v.GenericSchema<QuerySchemaResponse<ResourceProfileRow<TResource, TProfile>>>;
export function responseSchema<
  TResource extends {
    key: string;
    relations?: Record<string, unknown>;
    $infer: { query: Record<string, unknown> };
  },
  const TOverride extends QueryResponseSchemaOverride<ResourceRow<TResource>>,
>(
  resource: TResource,
  override: QueryResponseSchemaOverride<ResourceRow<TResource>> & TOverride,
): v.GenericSchema<QuerySchemaResponse<OverrideRow<ResourceRow<TResource>, TOverride>>>;
export function responseSchema<
  TResource extends {
    key: string;
    relations?: Record<string, unknown>;
    $infer: { query: Record<string, unknown> };
  },
>(resource: TResource): v.GenericSchema<QuerySchemaResponse<ResourceRow<TResource>>>;
export function responseSchema(
  resource: any,
  options?:
    | QueryResponseSchemaOverride
    | {
        load?: string;
        view?: string;
        summary?: boolean | v.GenericSchema;
        override?: QueryResponseSchemaOverride;
      },
): any {
  const hydrationOptions =
    options &&
    ("load" in options || "view" in options || "summary" in options || "override" in options)
      ? options
      : undefined;
  const override = hydrationOptions
    ? hydrationOptions.override
    : (options as QueryResponseSchemaOverride | undefined);
  // An explicit `view` wins; an explicit `load` opts out of the default view, as in `query()`.
  const viewName =
    hydrationOptions?.view ??
    (hydrationOptions?.load === undefined ? resource.defaultViews?.query : undefined);
  const view = viewName === undefined ? undefined : resource.views?.[viewName];
  if (viewName !== undefined && !view) throw new Error(`Unknown view "${viewName}"`);
  const row = responseRowSchema(
    resource,
    String(resource.key),
    responseRelations(resource, hydrationOptions?.load),
    override,
    view,
  );
  return v.strictObject({
    ...(hydrationOptions?.summary
      ? {
          summary:
            hydrationOptions.summary === true
              ? summaryResponseSchema(resource)
              : hydrationOptions.summary,
        }
      : {}),
    rows: v.array(row),
    pageInfo: v.union(
      (
        [
          {
            mode: v.literal("offset"),
            pageIndex: v.pipe(v.number(), v.integer(), v.minValue(1)),
            pageSize: v.pipe(v.number(), v.integer(), v.minValue(1)),
            hasNextPage: v.boolean(),
          },
          {
            mode: v.literal("cursor"),
            pageSize: v.pipe(v.number(), v.integer(), v.minValue(1)),
            nextCursor: v.nullable(v.string()),
          },
        ] as const
      ).flatMap((mode) =>
        (
          [
            {
              count: v.literal("none"),
              rowCount: v.null(),
            },
            {
              count: v.literal("exact"),
              rowCount: v.pipe(v.number(), v.integer(), v.minValue(0)),
            },
            {
              count: v.literal("capped"),
              rowCount: v.pipe(v.number(), v.integer(), v.minValue(0)),
              exact: v.boolean(),
            },
            {
              count: v.literal("estimated"),
              rowCount: v.pipe(v.number(), v.integer(), v.minValue(0)),
            },
          ] as const
        ).map((count) => v.strictObject({ ...mode, ...count })),
      ) as any,
    ),
    facets: v.optional(
      v.array(
        v.strictObject({
          key: v.string(),
          options: v.array(
            v.strictObject({
              value: v.unknown(),
              count: v.pipe(v.number(), v.integer(), v.minValue(0)),
            }),
          ),
          nextCursor: v.optional(v.nullable(v.string())),
          total: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
          missing: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
          status: v.optional(v.picklist(["ok", "skipped"])),
          reason: v.optional(v.literal("above-cap")),
        }),
      ),
    ),
  });
}
