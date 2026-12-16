import { Column, getColumns, is, SQL, sql } from "drizzle-orm";
import type { TypedQueryBuilder } from "drizzle-orm/query-builders/query-builder";
import type { ModelDefinitions } from "./model-types.js";
import type { QueryEngineDb, QueryEngineSchema } from "./types.js";

export type VirtualFieldKind = "text" | "number" | "boolean" | "timestamp" | "scalar";

export interface VirtualField<
  T = unknown,
  TTable = any,
  TDb = any,
  TKind extends VirtualFieldKind = VirtualFieldKind,
> {
  readonly nullable?: boolean;
  readonly kind: TKind;
  readonly resolve: (table: TTable, context: { db: TDb }) => SQL<T>;
}

type ScalarResult<Q extends TypedQueryBuilder<any, any>> =
  Q["_"]["result"] extends Array<infer R> ? R[keyof R] | null : never;

type IsUnion<T, All = T> = T extends All ? ([All] extends [T] ? false : true) : never;
type SingleScalar<Q extends TypedQueryBuilder<any, any>> =
  keyof Q["_"]["selectedFields"] extends never
    ? false
    : IsUnion<keyof Q["_"]["selectedFields"]> extends true
      ? false
      : Q["_"]["selectedFields"][keyof Q["_"]["selectedFields"]] extends Column | SQL | SQL.Aliased
        ? true
        : false;

function expression<T, TKind extends VirtualFieldKind>(kind: TKind, decode: (value: any) => T) {
  return <TTable, TDb = QueryEngineDb>(
    factory: SQL | ((table: TTable, context: { db: TDb }) => SQL),
  ): VirtualField<T, TTable, TDb, TKind> => ({
    kind,
    resolve: (table, context) => {
      const value = typeof factory === "function" ? factory(table, context) : factory;
      return sql`${value}`.mapWith(decode);
    },
  });
}

/** SQL expressions are built lazily, using the owning table alias and current transaction. */
interface ExpressionFactory<T, TKind extends VirtualFieldKind> {
  (value: SQL): VirtualField<T, any, any, TKind>;
  <TTable, TDb = QueryEngineDb>(
    factory: (table: TTable, context: { db: TDb }) => SQL,
  ): VirtualField<T, TTable, TDb, TKind>;
}

export interface VirtualHelpers {
  text: ExpressionFactory<string, "text">;
  number: ExpressionFactory<number, "number">;
  boolean: ExpressionFactory<boolean, "boolean">;
  timestamp: ExpressionFactory<Date, "timestamp">;
  nullable<T, TTable, TDb, TKind extends VirtualFieldKind>(
    field: VirtualField<T, TTable, TDb, TKind>,
  ): VirtualField<T | null, TTable, TDb, TKind>;
  scalar<TTable, TDb, Q extends TypedQueryBuilder<any, any>>(
    factory: (
      table: TTable,
      context: { db: TDb },
    ) => Q & (SingleScalar<NoInfer<Q>> extends false ? never : unknown),
  ): VirtualField<ScalarResult<Q>, TTable, TDb, "scalar">;
  scalar<Q extends TypedQueryBuilder<any, any>>(
    query: Q & (SingleScalar<NoInfer<Q>> extends false ? never : unknown),
  ): VirtualField<ScalarResult<Q>, any, any, "scalar">;
}

export const virtual: VirtualHelpers = {
  text: expression("text", String),
  number: expression("number", Number),
  boolean: expression("boolean", (value) => value === true || value === "t" || value === 1),
  timestamp: expression("timestamp", (value) => (value instanceof Date ? value : new Date(value))),
  nullable<T, TTable, TDb, TKind extends VirtualFieldKind>(
    field: VirtualField<T, TTable, TDb, TKind>,
  ): VirtualField<T | null, TTable, TDb, TKind> {
    return { ...field, nullable: true };
  },
  scalar<TTable, TDb, Q extends TypedQueryBuilder<any, any>>(
    factory:
      | Q
      | ((
          table: TTable,
          context: { db: TDb },
        ) => Q & (SingleScalar<NoInfer<Q>> extends false ? never : unknown)),
  ): VirtualField<ScalarResult<Q>, TTable, TDb, "scalar"> {
    return {
      kind: "scalar",
      nullable: true,
      resolve(table, context) {
        const query = typeof factory === "function" ? factory(table, context) : factory;
        const fields = Object.values((query as any).getSelectedFields());
        if (fields.length !== 1) throw new Error("A scalar virtual must select exactly one column");
        const field: any = fields[0];
        if (!is(field, Column) && !is(field, SQL) && !is(field, SQL.Aliased))
          throw new Error("A scalar virtual must select one scalar expression");
        const decoder = is(field, SQL.Aliased)
          ? (field.sql as any).decoder
          : ((field as any).decoder ?? field);
        return sql`(${query.getSQL()})`.mapWith(
          typeof decoder?.mapFromDriverValue === "function"
            ? decoder
            : { mapFromDriverValue: (v: unknown) => v },
        ) as SQL<ScalarResult<Q>>;
      },
    };
  },
};

type ModelFor<
  S extends QueryEngineSchema,
  D extends QueryEngineDb,
  K extends keyof S,
> = NonNullable<ModelDefinitions<S, D>[K]>;

/**
 * Type one model of `createQueryEngine({ models })` on its own, outside the engine call: the
 * definition comes back as is, checked against the table. Pass `{ schema, db }` so a `virtual`
 * factory's `(table, { db })` is typed with your database.
 *
 * ```ts
 * const users = defineModel({ schema, db }, "users", {
 *   private: ["passwordHash"],
 *   virtual: (t, { db }) => ({ fullName: virtual.text(sql`${t.first} || ' ' || ${t.last}`) }),
 * });
 * createQueryEngine({ db, schema, relations, models: { users } });
 * ```
 */
export function defineModel<
  S extends QueryEngineSchema,
  D extends QueryEngineDb,
  const K extends Extract<keyof S, string>,
  const T extends ModelFor<S, D, K>,
>(source: { schema: S; db: D }, table: K, definition: T & ModelFor<S, D, K>): T;
export function defineModel<
  S extends QueryEngineSchema,
  const K extends Extract<keyof S, string>,
  const T extends ModelFor<S, QueryEngineDb, K>,
>(schema: S, table: K, definition: T & ModelFor<S, QueryEngineDb, K>): T;
export function defineModel(source: any, table: string, definition: unknown): unknown {
  const schema =
    source && typeof source === "object" && "schema" in source && "db" in source
      ? source.schema
      : source;
  if (!schema || typeof schema !== "object" || !(table in schema))
    throw new Error(`Unknown model "${table}"`);
  return definition;
}

export interface RuntimeModel {
  private?: readonly string[];
  hidden?: readonly string[];
  virtual?: Record<string, VirtualField>;
}

/** Resolve model factories with contextual table/database types and retain alias-aware execution. */
export function resolveModels(
  schema: Record<string, any>,
  db: QueryEngineDb,
  definitions: Record<string, any>,
): Record<string, RuntimeModel> {
  const models: Record<string, RuntimeModel> = {};
  for (const [name, model] of Object.entries(definitions)) {
    if (typeof model.virtual !== "function") {
      models[name] = model;
      continue;
    }
    if (!schema[name]) throw new Error(`Unknown model "${name}"`);
    const factory = model.virtual;
    const cache = new WeakMap<object, WeakMap<object, Record<string, VirtualField>>>();
    function fields(table: object, database: QueryEngineDb): Record<string, VirtualField> {
      let databases = cache.get(table);
      if (!databases) {
        databases = new WeakMap();
        cache.set(table, databases);
      }
      let resolved = databases.get(database);
      if (!resolved) {
        resolved = factory(table, { db: database });
        if (!resolved || typeof resolved !== "object" || Array.isArray(resolved))
          throw new Error(`Invalid virtual fields for "${name}"`);
        for (const [key, field] of Object.entries(resolved)) {
          if (!field || typeof field.resolve !== "function")
            throw new Error(`Invalid virtual "${name}.${key}"`);
        }
        databases.set(database, resolved);
      }
      return resolved;
    }
    const virtuals: Record<string, VirtualField> = {};
    for (const [key, field] of Object.entries(fields(schema[name], db))) {
      virtuals[key] = {
        ...field,
        resolve(table, context) {
          const selected = fields(table, context.db)[key];
          if (!selected) throw new Error(`Missing virtual "${name}.${key}" in factory result`);
          return selected.resolve(table, context);
        },
      };
    }
    models[name] = { ...model, virtual: virtuals };
  }
  return models;
}

export function hasModelPolicies(
  config: { models?: Record<string, RuntimeModel>; relations: Record<string, any> },
  root: string,
  relations: Record<string, any> | undefined,
): boolean {
  const model = config.models?.[root];
  if (model?.private?.length || model?.hidden?.length) return true;
  return Object.entries(relations ?? {}).some(([name, selection]) => {
    const target = config.relations[root]?.relations?.[name]?.targetTableName;
    return (
      target && hasModelPolicies(config, target, selection === true ? undefined : selection.with)
    );
  });
}

export interface RuntimeView {
  select: Record<string, true | RuntimeView>;
  queryable?: unknown;
}

/**
 * The field paths a view selects, as `queryable: "selected"` reads them: each selected column or
 * virtual, `rel.<column>` for the visible columns of a `rel: true` relation (what it hydrates),
 * and the nested paths of a `rel: { select }` relation.
 */
export function selectedFieldPaths(
  config: {
    schema: Record<string, any>;
    relations: Record<string, any>;
    models?: Record<string, RuntimeModel>;
  },
  root: string,
  view: RuntimeView,
  prefix = "",
): string[] {
  const columns = getColumns(config.schema[root]);
  const model = config.models?.[root];
  const paths: string[] = [];
  for (const [key, value] of Object.entries(view.select)) {
    if (key in columns || model?.virtual?.[key]) {
      paths.push(`${prefix}${key}`);
      continue;
    }
    const target = config.relations[root]?.relations?.[key]?.targetTableName;
    if (!target) continue;
    if (value === true) {
      const targetModel = config.models?.[target];
      for (const column of Object.keys(getColumns(config.schema[target]))) {
        if (targetModel?.private?.includes(column) || targetModel?.hidden?.includes(column))
          continue;
        paths.push(`${prefix}${key}.${column}`);
      }
      continue;
    }
    paths.push(...selectedFieldPaths(config, target, value, `${prefix}${key}.`));
  }
  return paths;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mergeSelect(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === false) {
      delete result[key];
      continue;
    }
    const current = result[key];
    if (
      isPlainObject(value) &&
      isPlainObject(value.select) &&
      isPlainObject(current) &&
      isPlainObject(current.select)
    ) {
      result[key] = { ...current, select: mergeSelect(current.select, value.select) };
      continue;
    }
    result[key] = value;
  }
  return result;
}

type ViewSelectInput = {
  readonly [key: string]: true | false | { readonly select: ViewSelectInput };
};
type Simplify<T> = { [K in keyof T]: T[K] } & {};

type MergeSelect<B, P> = Simplify<{
  -readonly [
    K in keyof B | keyof P as K extends keyof P ? (P[K] extends false ? never : K) : K
  ]: K extends keyof P
    ? P[K] extends { select: infer PS }
      ? K extends keyof B
        ? B[K] extends { select: infer BS }
          ? { select: MergeSelect<BS, PS> }
          : { select: MergeSelect<{}, PS> }
        : { select: MergeSelect<{}, PS> }
      : P[K]
    : K extends keyof B
      ? B[K] extends { select: infer BS }
        ? { select: MergeSelect<BS, {}> }
        : B[K]
      : never;
}>;

/** The view `extendView(base, patch)` returns. */
export type ExtendedView<B, P> = Simplify<
  {
    select: MergeSelect<
      B extends { select: infer BS } ? BS : {},
      P extends { select: infer PS } ? PS : {}
    >;
  } & (P extends { queryable: infer Q }
    ? { queryable: Q }
    : B extends { queryable: infer Q }
      ? { queryable: Q }
      : {})
>;

/**
 * Derive a view from another: `patch.select` is merged into `base.select`, relation by relation.
 * `false` drops a key; `true` and `{ select }` replace each other; `patch.queryable` replaces
 * `base.queryable`. Literals need no `as const`.
 *
 * ```ts
 * const list = { select: { name: true, company: { select: { name: true } } } };
 * const detail = extendView(list, { select: { email: true, company: { select: { country: true } } } });
 * ```
 */
export function extendView<
  const B extends { readonly select: ViewSelectInput; readonly queryable?: unknown },
  const P extends { readonly select?: ViewSelectInput; readonly queryable?: unknown },
>(base: B, patch: P): ExtendedView<B, P> {
  if (!isPlainObject(base) || !isPlainObject(base.select))
    throw new Error("extendView needs a base view with a select object");
  if (!isPlainObject(patch)) throw new Error("extendView needs a patch object");
  const view: Record<string, unknown> = {
    select: mergeSelect(
      base.select as Record<string, unknown>,
      (patch.select ?? {}) as Record<string, unknown>,
    ),
  };
  const queryable = patch.queryable ?? base.queryable;
  if (queryable !== undefined) view.queryable = queryable;
  return view as ExtendedView<B, P>;
}

export function validateModels(
  schema: Record<string, any>,
  models: Record<string, RuntimeModel>,
  relations: Record<string, any>,
): void {
  for (const [name, model] of Object.entries(models)) {
    if (!schema[name]) throw new Error(`Unknown model "${name}"`);
    const columns = getColumns(schema[name]);
    for (const key of [...(model.private ?? []), ...(model.hidden ?? [])]) {
      if (!(key in columns) && !model.virtual?.[key])
        throw new Error(`Unknown model field "${name}.${key}"`);
    }
    for (const [key, field] of Object.entries(model.virtual ?? {})) {
      if (key in columns) throw new Error(`Virtual field collides with column "${name}.${key}"`);
      if (key in (relations[name]?.relations ?? {}))
        throw new Error(`Virtual field collides with relation "${name}.${key}"`);
      if (!field || typeof field.resolve !== "function")
        throw new Error(`Invalid virtual "${name}.${key}"`);
    }
  }
}

export interface Projection {
  config(db: QueryEngineDb, root?: boolean): Record<string, any>;
  project(row: Record<string, any>): Record<string, any>;
}

/** Compile once per view; only virtual SQL construction depends on the execution database. */
export function compileProjection(
  config: {
    schema: Record<string, any>;
    relations: Record<string, any>;
    models?: Record<string, RuntimeModel>;
  },
  root: string,
  available: Record<string, any> | undefined,
  view?: RuntimeView,
): Projection {
  const model = config.models?.[root];
  const columns = getColumns(config.schema[root]);
  const privateFields = new Set(model?.private ?? []);
  const hiddenFields = new Set(model?.hidden ?? []);
  const scalarKeys: string[] = [];
  const extras: Record<string, VirtualField> = {};
  const nested: Record<string, Projection> = {};
  if (view && (!view.select || typeof view.select !== "object" || Array.isArray(view.select))) {
    throw new Error(`Invalid view selection for "${root}"`);
  }
  const selection =
    view?.select ??
    Object.fromEntries([
      ...Object.keys(columns)
        .filter((key) => !privateFields.has(key) && !hiddenFields.has(key))
        .map((key) => [key, true]),
      ...Object.entries(available ?? {}),
    ]);
  for (const [key, value] of Object.entries(selection)) {
    if (privateFields.has(key)) throw new Error(`Cannot select private field "${root}.${key}"`);
    if (key in columns || model?.virtual?.[key]) {
      if (value !== true) throw new Error(`Invalid scalar selection "${root}.${key}"`);
      scalarKeys.push(key);
      if (model?.virtual?.[key]) extras[key] = model.virtual[key];
      continue;
    }
    const relation = config.relations[root]?.relations?.[key];
    if (!relation || !available?.[key]) throw new Error(`Unknown selection "${root}.${key}"`);
    const childAvailable = available[key] === true ? undefined : available[key].with;
    let childRelations;
    let childView;
    if (value !== true) {
      childRelations = view ? childAvailable : (value as any).with;
      childView = view ? (value as RuntimeView) : undefined;
    }
    nested[key] = compileProjection(config, relation.targetTableName, childRelations, childView);
  }
  return {
    config(db, isRoot = false) {
      const selectedColumns = Object.fromEntries(
        scalarKeys.filter((key) => key in columns).map((key) => [key, true]),
      );
      // Hydration orders by ID before stripping internal fields from the result.
      if (isRoot) selectedColumns.id = true;
      // Keep an empty nested selection valid SQL; projection strips this internal column.
      if (!scalarKeys.length && !Object.keys(nested).length) {
        selectedColumns[Object.keys(columns)[0]!] = true;
      }
      return {
        columns: selectedColumns,
        ...(Object.keys(extras).length
          ? {
              extras: Object.fromEntries(
                Object.entries(extras).map(([key, field]) => [
                  key,
                  (table: any) => field.resolve(table, { db }),
                ]),
              ),
            }
          : {}),
        with: Object.fromEntries(
          Object.entries(nested).map(([key, child]) => [key, child.config(db)]),
        ),
      };
    },
    project(row) {
      const result: Record<string, any> = {};
      for (const key of scalarKeys) {
        if (!(key in row))
          throw new Error(`Missing selected field "${root}.${key}" in row strategy result`);
        result[key] = row[key];
      }
      for (const [key, child] of Object.entries(nested)) {
        if (!(key in row))
          throw new Error(`Missing selected relation "${root}.${key}" in row strategy result`);
        const value = row[key];
        result[key] = Array.isArray(value)
          ? value.map((item) => child.project(item))
          : value == null
            ? value
            : child.project(value);
      }
      return result;
    },
  };
}
