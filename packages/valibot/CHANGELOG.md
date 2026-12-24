# @drizzle-resource/valibot

## 3.0.1

### Patch Changes

- Updated dependencies [[`2e2806f`](https://github.com/ChronicStone/drizzle-resource/commit/2e2806fdc9f8372bf6befcac24ddd97fa814ad9e)]:
  - @drizzle-resource/core@3.0.1

## 3.0.0

### Major Changes

- [#60](https://github.com/ChronicStone/drizzle-resource/pull/60) [`1bc13e3`](https://github.com/ChronicStone/drizzle-resource/commit/1bc13e3d26cfb59acc0aef29a924f5e95c512a88) Thanks [@ChronicStone](https://github.com/ChronicStone)! - ### New features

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

### Patch Changes

- [#62](https://github.com/ChronicStone/drizzle-resource/pull/62) [`3af8246`](https://github.com/ChronicStone/drizzle-resource/commit/3af82467ddde6282ebee2b150916ffb3f6e35e4e) Thanks [@ChronicStone](https://github.com/ChronicStone)! - A validated request that names no search fields now keeps `fields: []`, and the engine searches the defaults the caller's `query.access` leaves. Before, the schema copied every default search field into the request, so a client whose access rule hides one default search field got a 403 on every plain list request.

  The Vine schema also reads a `null` search value as an empty search. Adonis sends an empty string as `null` (`convertEmptyStringsToNull`), and the validated request used to come out without `search.value`.

  `QueryRequestVineSchema` takes a second, optional type parameter for the payload's field keys. Widen it to `string` (`QueryRequestVineSchema<Field, string>`) for a client whose keys are not typed against the resource, such as a generic table, while the validated output stays typed.

- Updated dependencies [[`1bc13e3`](https://github.com/ChronicStone/drizzle-resource/commit/1bc13e3d26cfb59acc0aef29a924f5e95c512a88), [`3af8246`](https://github.com/ChronicStone/drizzle-resource/commit/3af82467ddde6282ebee2b150916ffb3f6e35e4e), [`3af8246`](https://github.com/ChronicStone/drizzle-resource/commit/3af82467ddde6282ebee2b150916ffb3f6e35e4e)]:
  - @drizzle-resource/core@3.0.0

## 2.0.2

### Patch Changes

- Updated dependencies [[`98f0990`](https://github.com/ChronicStone/drizzle-resource/commit/98f09908dbb3706ad139b7949d4b7388a067b247)]:
  - @drizzle-resource/core@2.2.0

## 2.0.1

### Patch Changes

- Updated dependencies [[`0a23aea`](https://github.com/ChronicStone/drizzle-resource/commit/0a23aeac755d9bc388eaae264923ef74d5096073)]:
  - @drizzle-resource/core@2.1.0

## 2.0.0

### Major Changes

- [#53](https://github.com/ChronicStone/drizzle-resource/pull/53) [`5f7bb35`](https://github.com/ChronicStone/drizzle-resource/commit/5f7bb3552a893940ea9abec76b05c90b2851430f) Thanks [@ChronicStone](https://github.com/ChronicStone)! - List requests are now bounded by rows, never by time. A count, a facet or a summary always answers, or throws the database's own error.

  Removed: `query.timeouts` (`count`, `facets`, `summary`), `ResourceQueryTimeoutsConfig` and `search.planBudget`. Delete them; they are type errors now. `pageInfo.reason: "timeout"`, the facet `status: "timeout"`, `summaryStatus` and `executeSummaryQuery().status` are gone from the types, and the Zod and Valibot response schemas reject them. A `statement_timeout` set on your connection still applies and throws like any query.

  Added `query.pagination.maxCount` (`"capped"` by default): the most expensive count a client gets, ordered `none`, `estimated`, `capped`, `exact`. A request that asks for more is lowered, and `pageInfo.count` says which count ran. Offset pages therefore count `capped` by default instead of `exact`: set `pagination: { maxCount: "exact" }` on a resource that shows exact totals. `defineResource` throws when `defaults.pagination.count` is above `maxCount`. `scan({ count: "exact" })` is never lowered. Code that reads `pageInfo.count === "exact"` must handle `capped`.

  A search over trigram-indexed columns spanning the root and a relation now counts its matches through the indexes first (a probe, up to 10,001 rows, or `countCap + 1` for a capped count with a larger cap), and the count and the page follow it. There is no time budget, no retry on another plan, and the plan is the same inside your own transaction. `count: "none"` still runs the probe. Facets and summaries keep the ordinary plan.

  `explain()` drops the `attempt`, `budget`, `final`, `attemptNumber`, `countOutcome`, `timeout` and `failure` fields of `ExplainStage` and gains `search?: "probe" | "indexed" | "ordinary"`. `facets.whenCapped: "skip"` now skips facets only when the count reaches the cap.

### Patch Changes

- Updated dependencies [[`c8e7879`](https://github.com/ChronicStone/drizzle-resource/commit/c8e78797efc9bc7630b3b9b5ba91becaf9f6882a), [`5f7bb35`](https://github.com/ChronicStone/drizzle-resource/commit/5f7bb3552a893940ea9abec76b05c90b2851430f)]:
  - @drizzle-resource/core@2.0.0

## 1.2.0

### Minor Changes

- [#50](https://github.com/ChronicStone/drizzle-resource/pull/50) [`9c3bf97`](https://github.com/ChronicStone/drizzle-resource/commit/9c3bf97cfdca8f0ac3fac49e8ea25b00ec5a143d) Thanks [@ChronicStone](https://github.com/ChronicStone)! - Add `capped` and `estimated` count modes, with `pagination.countCap` (10,000 by default) and typed `pageInfo` variants, so a page can show "10,000+" without reading every matching row. Offset pages read `hasNextPage` from a one-row lookahead whenever the count is not exact.

  Add opt-in guards: `validation.maxPageIndex` (also enforced by the Zod, Valibot and Vine request schemas), `facets.whenCapped: "skip"` and per-stage `timeouts` for the count, facets and summary. A stage that times out degrades instead of failing the request. Every facet result now carries `status: "ok" | "skipped" | "timeout"`, and a summary carries `summaryStatus`.

  Search without an exact count no longer trusts PostgreSQL's cost estimate, which took a rare term through the whole sort index. The count and the page each get bounded attempts: the ordinary plan under a time budget (`search.planBudget`, 25 ms by default), then the trigram-indexed plan under four times that budget, then the ordinary plan with no budget. A common term usually finishes in the first attempt. A term that matches nearly every row can miss the 25 ms budget and finish on a later attempt; raise `planBudget` if your ordinary search page takes longer than that. With a capped count, the count's result chooses where the page starts: a count under its cap starts it on the indexed plan, a count that hit the cap starts it on the ordinary plan. An `estimated` count over a search across tables falls back to `capped` and behaves the same way.

  Type changes to check in your code:

  - An exhaustive `switch (pageInfo.count)` must now handle `"capped"` and `"estimated"`.
  - A `QueryCountMode` value no longer fits a parameter typed `"none" | "exact"`.
  - `QueryFacetResult` gains an optional `status` and `reason`. Facets you write by hand keep compiling, and an absent `status` means `ok`. Use `QueryFacetOutcome` to narrow on `status`.
  - `scan` accepts any `QueryCountMode` and rejects `"capped"` and `"estimated"` at runtime.
  - `ResourceRuntimeQueryConfig` gains a required `timeouts` member. An object you build by hand and type as one needs it.

  Search budgets and `timeouts` apply only when the engine owns the connection. With `db: tx` (your own transaction) the engine sets no `statement_timeout` and picks the search plan as before, because statements that overlap on one connection would share the limit.

### Patch Changes

- Updated dependencies [[`55d2ff0`](https://github.com/ChronicStone/drizzle-resource/commit/55d2ff052a323dd0d1f5adfbaa24b15c9836ea31), [`9c3bf97`](https://github.com/ChronicStone/drizzle-resource/commit/9c3bf97cfdca8f0ac3fac49e8ea25b00ec5a143d), [`64d5218`](https://github.com/ChronicStone/drizzle-resource/commit/64d5218682747f55ccc9228e4e7423bd6e3add46), [`654d343`](https://github.com/ChronicStone/drizzle-resource/commit/654d3439d58273c0aa2c14e73c4f6b31a8da1be5), [`becec96`](https://github.com/ChronicStone/drizzle-resource/commit/becec96c8aa2ff2c1ea6256b9d64cccdd98a0bbf)]:
  - @drizzle-resource/core@1.3.0

## 1.1.1

### Patch Changes

- [#44](https://github.com/ChronicStone/drizzle-resource/pull/44) [`2062a7a`](https://github.com/ChronicStone/drizzle-resource/commit/2062a7af8ede024d46039eea28e20b2a6d3d7795) Thanks [@ChronicStone](https://github.com/ChronicStone)! - `requestSchema` from `drizzle-resource/zod` and `drizzle-resource/valibot` now returns a typed schema instead of `any`. Parsing gives a `QueryRequestSchemaOutput` (the request with every default filled in, without `context`), the same shape the Vine schema already returned.
- Updated dependencies [[`2062a7a`](https://github.com/ChronicStone/drizzle-resource/commit/2062a7af8ede024d46039eea28e20b2a6d3d7795), [`37357ed`](https://github.com/ChronicStone/drizzle-resource/commit/37357ed40499ba62adfe50a0fda2eedf14a487ea)]:
  - @drizzle-resource/core@1.2.1

## 1.1.0

### Minor Changes

- [#42](https://github.com/ChronicStone/drizzle-resource/pull/42) [`92be268`](https://github.com/ChronicStone/drizzle-resource/commit/92be268ec42988643cd2c091d8bc8b4b25391d6a) Thanks [@ChronicStone](https://github.com/ChronicStone)! - Add the `isEmpty` and `isNotEmpty` filter operators (null, `''` on text, empty arrays, or no related row on a relation path) and the facet `missing` count, requested with `missing: true`. A filter that tests a relation for emptiness reads every condition on that relation through `EXISTS`, so an `or` with a value keeps the rows without the relation.

  `isNot` now excludes every listed value instead of only the first, and on a to-many path reads « has none of the values » (`NOT EXISTS`) instead of « has one related row with another value ».

  To-one relations are now LEFT joined for sorting and selection: sorting on an optional linked field no longer hides the rows that have no linked row, and counts include them.

## 1.0.1

### Patch Changes

- [#39](https://github.com/ChronicStone/drizzle-resource/pull/39) [`f0b0539`](https://github.com/ChronicStone/drizzle-resource/commit/f0b05396f88dcf5be4cdb2f0e44385a7c5bef62d) Thanks [@ChronicStone](https://github.com/ChronicStone)! - Fix facets on virtual fields, which failed with a Drizzle alias error, or a PostgreSQL `GROUP BY` error when the virtual's SQL carried parameters. The Vine, Zod and Valibot request schemas now refuse filter values outside a PostgreSQL enum column's values, directly or through a relation path, so the request fails validation instead of reaching PostgreSQL as an invalid enum input.
