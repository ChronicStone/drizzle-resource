---
"drizzle-resource": minor
"@drizzle-resource/core": minor
"@drizzle-resource/nestjs": minor
---

Add `drizzle-resource/nestjs`: `DrizzleResourceModule.forRoot` / `forRootAsync` connect an engine at boot, `forFeature` and `@InjectResource(resource)` inject resources into services, `ResourceQueryPipe` validates a list request with the schema `requestSchema(resource)` gives (Zod, Valibot or Vine) and answers 400 with every issue's path, and `serverTiming: true` writes a `Server-Timing` header with the time of each stage.

Add `engine.connect(db, { onQuery })`: define the engine with `db: drizzle.mock({ relations })` at module scope, with every type inferred, and attach the real database once it exists. A call made before `connect` throws and says what to do.
