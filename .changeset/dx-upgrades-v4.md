---
"drizzle-resource": major
"@drizzle-resource/core": major
"@drizzle-resource/zod": major
"@drizzle-resource/valibot": major
"@drizzle-resource/vine": major
---

### New features

- **Sorting null placement (`query.sort.nulls`)**: configure `"first"`, `"last"`, or per-field overrides on a resource (or globally via engine `defaults.sort.nulls`). Works across `ORDER BY`, cursor pagination boundaries, and `checkIndexes()` index suggestions, while leaving root `NOT NULL` columns as plain `ORDER BY`.
- **Typed and partial server requests**: `request` and all of its keys (`pagination`, `sorting`, `filters`, `search`, `facets`) are optional on resource query methods. `filters` accepts a typed `(f) => ...` callback, `search` accepts a plain string, `pagination` fills omitted keys from defaults, and `resource.$infer.request` exposes the resource's exact request type. `requestSchema(resource)` in `zod`, `valibot`, and `vine` now infers the resource's field union directly.
- **Context-aware field rules (`views.<name>.queryable` and `query.access`)**: views can opt in to restricting queryable fields (`"selected"`, `{ from: "selected", include, exclude }`, or explicit rules), and `query.access(context)` enforces per-caller field restrictions (or references a view via `{ view }`) across every query method while keeping `query.scope` trusted and pruning `search.defaults`.
- **Default views and view composition (`defaultView`, `extendView`)**: set `defaultView` (`"list"` or `{ query, findById }`) directly on a resource instead of duplicating `hydration.profiles`; `responseSchema(resource)` in `zod` and `valibot` follows `defaultView.query` automatically. Use `extendView(base, patch)` to deep-merge nested `select` trees and drop keys with `false`.
- **Engine-wide defaults**: pass `defaults: { pagination, validation, facets, sort }` to `createQueryEngine(...)` so resources inherit shared settings. Setting `defaults.pagination.mode: "cursor"` without `modes` defaults allowed modes to `["cursor"]`.
- **DX helpers**: added `resource.scanIds(args, consume)` for streaming batched IDs without row hydration, `defineModel(schema | { schema, db }, table, def)` for splitting model files without `satisfies` boilerplate, and `AnyResource` / `AnyQueryResource` type aliases.
- **`caseSensitive` index-check warning**: `checkIndexes()` now emits a `case-sensitive-non-text` warning when `filters.caseSensitive` lists a non-text column (including `pgEnum`).

### Breaking type changes

- **Typed `QueryRequestInput<TField>`**: concrete resources now require requests typed against their field union (`typeof resource.$infer.request`), and keys on `QueryRequestInput` are optional.
  - Requests parsed by `requestSchema(resource)` in `zod`, `valibot`, or `vine` pass straight into `resource.query({ request })` with no change, and their validated output keeps concrete `pagination`, `sorting`, `filters`, and `search`.
  - Code that manually annotated `request: QueryRequestInput` for a concrete resource should switch to `typeof resource.$infer.request` (or `QueryRequestInput<any>` for generic multi-resource helpers).
- **Text-only `filters.caseSensitive`**: `filters.caseSensitive` now only accepts text columns (`text`, `varchar`, `char`, `citext`) and `virtual.text` fields at compile time. Remove `uuid`, numeric, boolean, and timestamp columns (they were already no-ops at runtime).
