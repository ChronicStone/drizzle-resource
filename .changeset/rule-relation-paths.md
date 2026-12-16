---
"drizzle-resource": patch
"@drizzle-resource/core": patch
---

Field rules (`views.<name>.queryable`, `query.access`):

- accept relation paths: `hidden: ["customer"]` covers every field under `customer` (new `QueryFieldRelationPath` and `QueryFieldRulePath` types);
- accept `search.disabled` and `facets.disabled` next to the `allowed` lists;
- throw a typed `QueryFieldAccessError` (`code`, `resource`, `field`, `use`) instead of a plain `Error`, so an HTTP layer can answer 403.
