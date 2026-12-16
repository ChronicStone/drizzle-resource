---
"drizzle-resource": minor
"@drizzle-resource/core": minor
---

Add `resource.idsQuery({ request, context })`: the statement selecting every id a request matches, to embed in your own SQL instead of loading the ids. It applies the scope, filters and search exactly as `queryIds` does, ignores sorting and pagination, returns each root once, and works in `inArray(table.id, ...)`, `exists(...)`, `db.$with(...).as(...)` and `.as(alias)`. The new `QueryIdsSubquery` type has no `where`, so the scope cannot be replaced. A resource with a custom `strategy.ids` throws.
