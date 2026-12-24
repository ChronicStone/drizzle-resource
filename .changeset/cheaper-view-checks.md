---
"drizzle-resource": patch
"@drizzle-resource/core": patch
---

`defineResource({ views })` type-checks much faster. TypeScript used to expand the view check over every selectable column and relation of the table for every resource; it now checks only the views you write. On a 241-table API this cut the type-check from 25.4 to 19.6 million instantiations with one checker, and from 73.6 to 53.2 million with the default checkers. Inferred rows and the errors for wrong field, relation and view names are unchanged. One type changes: the arrays in `resource.views.<name>.queryable` are no longer `readonly`. A new test keeps the cost of views under a budget.
