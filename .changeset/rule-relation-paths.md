---
"drizzle-resource": patch
"@drizzle-resource/core": patch
---

Field rules (`views.<name>.queryable`, `query.access`) accept relation paths: `hidden: ["customer"]` covers every field under `customer`. New `QueryFieldRelationPath` and `QueryFieldRulePath` types.
