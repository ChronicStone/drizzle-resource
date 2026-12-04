---
"drizzle-resource": major
"@drizzle-resource/core": major
"@drizzle-resource/zod": major
"@drizzle-resource/valibot": major
---

List requests are now bounded by rows, never by time. A count, a facet or a summary always answers, or throws the database's own error.

Removed: `query.timeouts` (`count`, `facets`, `summary`), `ResourceQueryTimeoutsConfig` and `search.planBudget`. Delete them; they are type errors now. `pageInfo.reason: "timeout"`, the facet `status: "timeout"`, `summaryStatus` and `executeSummaryQuery().status` are gone from the types, and the Zod and Valibot response schemas reject them. A `statement_timeout` set on your connection still applies and throws like any query.

Added `query.pagination.maxCount` (`"capped"` by default): the most expensive count a client gets, ordered `none`, `estimated`, `capped`, `exact`. A request that asks for more is lowered, and `pageInfo.count` says which count ran. Offset pages therefore count `capped` by default instead of `exact`: set `pagination: { maxCount: "exact" }` on a resource that shows exact totals. `defineResource` throws when `defaults.pagination.count` is above `maxCount`. `scan({ count: "exact" })` is never lowered. Code that reads `pageInfo.count === "exact"` must handle `capped`.

A search over trigram-indexed columns spanning the root and a relation now counts its matches through the indexes first (a probe, up to 10,001 rows, or `countCap + 1` for a capped count with a larger cap), and the count and the page follow it. There is no time budget, no retry on another plan, and the plan is the same inside your own transaction. `count: "none"` still runs the probe. Facets and summaries keep the ordinary plan.

`explain()` drops the `attempt`, `budget`, `final`, `attemptNumber`, `countOutcome`, `timeout` and `failure` fields of `ExplainStage` and gains `search?: "probe" | "indexed" | "ordinary"`. `facets.whenCapped: "skip"` now skips facets only when the count reaches the cap.
