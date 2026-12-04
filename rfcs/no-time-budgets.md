# RFC: no time budgets in the list endpoint

Status: final, 2026-12-04. Breaking change (next major). Approved by the maintainer ("We can't make people queries fail like current version"), reviewed by Gemini 4 Neon (its findings are folded in, see the last section).

## Why

agora-scale ran the engine at 1M rows under load (thread "10x Volume List Performance Demo"). Two features decide behaviour by the clock, so the same request gives different answers on a quiet server and on a busy one:

1. `query.timeouts` (`count`, `facets`, `summary`) runs a stage under `SET LOCAL statement_timeout` and, when it runs over, drops the answer: the count becomes `{ count: "none", reason: "timeout" }`, a facet comes back with `status: "timeout"` and no options, a summary with `summaryStatus: "timeout"` and `null` values. The UI then shows "0 résultat" next to real rows.
2. `search.planBudget` (25 ms) picks the search plan by elapsed time: the ordinary plan gets 25 ms, then the trigram-indexed plan gets 100 ms, then the ordinary plan runs again with no limit. Under load, one request can take a different plan, pay 125 ms for nothing, and under a connection `statement_timeout` below the budget it throws the cancel error.

The count cap (`pagination.countCap`) was also easy to get around: the client picks the count mode, and nuxt-ui-tools always asks for `exact`.

## Decision

The engine bounds cost by **rows**, never by time. A stage either answers or throws a real database error; it never degrades because it was slow.

### 1. Remove `query.timeouts`

- Delete `ResourceQueryTimeoutsConfig`, `query.timeouts`, and the `statement_timeout` transactions.
- `QueryPageCount` loses `reason: "timeout"`. `count: "none"` means only "not asked for".
- `QueryFacetResult.status` becomes `"ok" | "skipped"`; `summaryStatus` is removed (summaries are always computed).
- `facets.whenCapped: "skip"` stays: it is decided by the cap, not by time.
- A connection-level `statement_timeout` set by the user still applies and throws as any query would.

### 2. The resource decides the count

- New `query.pagination.maxCount: "none" | "estimated" | "capped" | "exact"`, default `"capped"`: the most expensive count a client may get. (`maxCount`, like `maxPageSize`; `defaults.pagination.count` stays the client fallback.)
- Cost order: `none < estimated < capped < exact`. The engine uses `min(requested, maxCount)`. A client asking `exact` from a `capped` resource gets a capped count; a client asking `none` still gets none.
- `defineResource` throws when `defaults.pagination.count` is above `maxCount`.
- `scan({ count: "exact" })` is the server's own call and is never lowered.
- `pageInfo.count` already says which count was used; it is now the only place a client learns it.
- A resource set to `maxCount: "estimated"` lowers a client's `capped` to the planner's estimate: a guess above the cap instead of a true "10,000+".
- Breaking: offset pages used to default to `exact`. A resource that wants exact totals sets `pagination: { maxCount: "exact" }`.

### 3. Search plan chosen by rows, not time

Applies where the indexed plan exists: every searched column has a `pg_trgm` index and the search spans the root and a relation. It now covers every count mode, `exact` included, so one rule replaces both the time budget and the planner-cost comparison.

- **A probe counts the matches with the indexed plan, up to a limit.** The limit is 10,001, or `countCap + 1` for a capped count whose cap is above 10,000. Each union branch selects distinct root ids (a filter through a relation whose key is not unique would otherwise repeat a root and fill the branch's limit with copies) and stops at the limit; the outer count stops at the limit too. A truncated branch means more distinct roots match than the limit, so stopping it early never changes the answer.
- **The count comes from the probe.** `capped`: `min(found, countCap)`, exact when `found <= countCap`. `exact`: when the probe was not truncated it is the exact count and no second statement runs; when it was, the exact count runs on the ordinary plan (counting a million-row union would be slower).
- **The page follows the probe, at a fixed 10,000 rows.** Up to 10,000 matches: the page runs the indexed plan and sorts them. More: the page walks the sort index (ordinary plan) and stops after one page. The switch is an engine constant, not `countCap`: `countCap` is what the user sees, and a cap of 500 or 100,000 must not move the plan.
- **`count: "none"`** still runs the probe. Measured, it costs 1–35 ms, against 220–400 ms for a rare term on the ordinary plan. It ignores a cursor: rows after a cursor are a subset of all matches, so "at most 10,000" stays true.
- Facets and summaries keep the ordinary plan (unchanged, see below).
- `search.planBudget`, the attempts, savepoints, the planner-cost comparison and the caller-transaction exception are removed.

Measured through the engine afterwards (same database, quiet server, one warm run, whole request in ms; "before" is the current release with its 25 ms budget):

| Term             | capped before | capped after | none before | none after | exact before | exact after |
| ---------------- | ------------: | -----------: | ----------: | ---------: | -----------: | ----------: |
| `ord`            |           6.8 |         13.4 |         1.8 |       18.1 |          811 |         339 |
| `customer`       |          22.9 |         25.1 |         8.0 |       33.0 |          989 |         302 |
| `customer 1`     |          21.2 |         43.2 |         6.9 |       39.8 |          833 |         291 |
| `ord-0019`       |          80.5 |         84.1 |        65.6 |      108.5 |         62.6 |        56.2 |
| `ord-00199`      |          90.0 |         46.6 |        58.3 |       96.1 |         44.3 |        44.8 |
| `customer 19999` |          35.5 |          6.0 |        28.9 |       16.0 |          3.9 |         2.7 |
| `ord-00199999`   |          48.5 |         35.7 |        37.1 |       36.4 |         20.0 |        18.2 |
| `zzz`            |          29.4 |          3.5 |        32.4 |       16.1 |          2.3 |         0.8 |

What it costs: a request without a count on a common term pays the probe, 15 to 30 ms more than the 2 to 8 ms its page alone takes. What it buys: rare terms no longer pay the 25 ms budget first, `exact` on a common term drops from 0.8–1 s to 0.3 s (the planner's costs picked the indexed plan there), and on a busy server every request keeps the plan above instead of moving to another one.

Not solved by this change, as before it: a request whose matches are above the switch but whose sort has no index to walk (a sort through a relation, or an unindexed column), or a deep offset, still reads many rows on the ordinary plan. `checkIndexes` already reports both.

Measured on PostgreSQL 18, 4 CPUs, 1M orders, 20k customers, trigram indexes on `lower(orders.reference)` and `lower(customers.name)`, one warm run each (ms):

| Term             |   Matches | Ordinary count | Indexed count | Branch-limited count | Ordinary page | Indexed page |        New: count + page |
| ---------------- | --------: | -------------: | ------------: | -------------------: | ------------: | -----------: | -----------------------: |
| `ord`            | 1,000,000 |            4.3 |           6.3 |                  9.3 |           0.7 |          897 |                     10.0 |
| `customer`       | 1,000,000 |           22.3 |          10.9 |                 11.5 |           3.9 |          496 |                     15.4 |
| `customer 1`     |   555,550 |           24.6 |          16.1 |                 18.8 |           4.1 |          969 |                     22.9 |
| `ord-0019`       |    10,000 |            176 |          17.8 |                 16.7 |           163 |         32.6 |                     49.3 |
| `ord-00199`      |     1,000 |            338 |          47.6 |                 34.8 |           259 |         64.1 |                     98.9 |
| `customer 19999` |        50 |            248 |           1.5 |                  0.7 |           228 |          1.1 |                      1.8 |
| `ord-00199999`   |         1 |            294 |           9.4 |                  9.0 |           223 |          8.1 |                     17.1 |
| `zzz`            |         0 |            350 |           1.5 |                  0.6 |           406 |          0.8 | 0.6 (empty page skipped) |

The worst case of the new rule is 99 ms (1,000 matches); the old rule's worst case was 25 + 100 ms of budgets plus the ordinary plan (up to ~400 ms here). The cost is the same on a quiet and on a busy server, and so is the plan.

### 4. `explain()`

- Drops the attempts, budgets and `statement_timeout` notes, and the `attempt`, `budget`, `final` and `timeout` fields of `ExplainStage`.
- For a search with an indexed plan, explains the probe and then both page plans, each with the condition that selects it. Under `analyze` it runs the probe and then only the page plan the probe selects, as `query` does.

## What breaks for users

| Before                                                                                                      | After                                                                                                |
| ----------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `query.timeouts: { count, facets, summary }`                                                                | removed: a type error, delete it                                                                     |
| `search.planBudget`                                                                                         | removed: a type error, delete it                                                                     |
| `ResourceQueryTimeoutsConfig` export, `ResourceRuntimeQueryConfig.timeouts` and `.search.planBudget`        | removed                                                                                              |
| `pageInfo.reason === "timeout"`, facet `status: "timeout"`, `summaryStatus`, `executeSummaryQuery().status` | gone from the types                                                                                  |
| `ExplainStage.attempt`, `budget`, `final`, `timeout`                                                        | gone                                                                                                 |
| zod / valibot / vine response schemas accept the timeout fields                                             | they reject them                                                                                     |
| offset pages count `exact` by default                                                                       | `capped` unless the resource sets `pagination.maxCount: "exact"`                                     |
| client `count: "exact"` always honoured                                                                     | lowered to the resource's `maxCount`; code reading `pageInfo.count === "exact"` must handle `capped` |
| `facets.whenCapped: "skip"` also skipped after a count timeout                                              | only when the count reaches the cap                                                                  |
| a slow count, facet or summary degraded and answered 200                                                    | it runs to the end; a `statement_timeout` the app sets on its connection still cancels it and throws |

## Review (Gemini 4 Neon) and what changed

- **Repeated roots in a branch** (blocker): a filter through a relation with a non-unique key could fill a branch's limit with copies of one root. Fixed: branches select distinct root ids.
- **The plan switch tied to `countCap`**: decoupled, the switch is 10,000 rows and the probe reads 10,001 rows, more only for a capped count with a larger cap.
- **`scan` must not be lowered**: exempt.
- **Name**: `pagination.maxCount`.
- **`exact` searches**: use the probe too (adopted).
- **Facets and summaries on the indexed plan under the switch**: deferred to a follow-up. An `exclude-self` facet drops its own filter, so a common term with a selective filter would build a large union; it needs its own measurements.
- **Breaking list**: completed with the exports, explain fields, validator schemas and runtime changes.
