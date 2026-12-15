---
"drizzle-resource": minor
"@drizzle-resource/core": minor
---

Speed up search, facets, summaries, `findById` and multi-stage queries on PostgreSQL without changing API shapes:

- **Type-aware search pruning:** `uuid`, integer, boolean and enum columns are dropped from a search predicate when the term cannot appear in their text form (respecting PostgreSQL `LIKE` wildcards `%`, `_` and `\`), and whole UUIDs, matching booleans and matching enum labels compile to index-friendly `=` / `IN` predicates. Surviving trigram-indexed columns keep the cross-table indexed search plan even when non-text columns are in `search.allowed`.
- **`findById` on text primary keys:** compares root `id` as stored (`= $1`, `limit 1`) instead of `lower(id) = $1`, keeping the primary-key index.
- **Facets and summaries:** short-circuit facets that cannot match when the exact count is `0`; steer facets and summaries through the trigram-index union when a steered search has few matches; run `facet_weights` FK pre-aggregation without requiring `knownRowCount`, push root filters/scopes into it, and share one pass across facets on the same relation; group low-cardinality root facets above `splitAbove` in a single parallel pre-aggregation scan using cached `pg_stats`.
- **Stage overlap and catalog caching:** count the steered search probe straight from the union, overlap independent count, page and facet stages outside caller transactions, and reuse the engine database's cached catalog reads inside `db: tx`.
