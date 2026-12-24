# @drizzle-resource/nestjs

## 0.1.4

### Patch Changes

- Updated dependencies [[`2e2806f`](https://github.com/ChronicStone/drizzle-resource/commit/2e2806fdc9f8372bf6befcac24ddd97fa814ad9e)]:
  - @drizzle-resource/core@3.0.1

## 0.1.3

### Patch Changes

- Updated dependencies [[`1bc13e3`](https://github.com/ChronicStone/drizzle-resource/commit/1bc13e3d26cfb59acc0aef29a924f5e95c512a88), [`3af8246`](https://github.com/ChronicStone/drizzle-resource/commit/3af82467ddde6282ebee2b150916ffb3f6e35e4e), [`3af8246`](https://github.com/ChronicStone/drizzle-resource/commit/3af82467ddde6282ebee2b150916ffb3f6e35e4e)]:
  - @drizzle-resource/core@3.0.0

## 0.1.2

### Patch Changes

- Updated dependencies [[`98f0990`](https://github.com/ChronicStone/drizzle-resource/commit/98f09908dbb3706ad139b7949d4b7388a067b247)]:
  - @drizzle-resource/core@2.2.0

## 0.1.1

### Patch Changes

- Updated dependencies [[`0a23aea`](https://github.com/ChronicStone/drizzle-resource/commit/0a23aeac755d9bc388eaae264923ef74d5096073)]:
  - @drizzle-resource/core@2.1.0

## 0.1.0

### Minor Changes

- [#54](https://github.com/ChronicStone/drizzle-resource/pull/54) [`c8e7879`](https://github.com/ChronicStone/drizzle-resource/commit/c8e78797efc9bc7630b3b9b5ba91becaf9f6882a) Thanks [@ChronicStone](https://github.com/ChronicStone)! - Add `drizzle-resource/nestjs`: `DrizzleResourceModule.forRoot` / `forRootAsync` connect an engine at boot, `forFeature` and `@InjectResource(resource)` inject resources into services, `ResourceQueryPipe` validates a list request with the schema `requestSchema(resource)` gives (Zod, Valibot or Vine) and answers 400 with every issue's path, and `serverTiming: true` writes a `Server-Timing` header with the time of each stage.

  Add `engine.connect(db, { onQuery })`: define the engine with `db: drizzle.mock({ relations })` at module scope, with every type inferred, and attach the real database once it exists. A call made before `connect` throws and says what to do.

### Patch Changes

- Updated dependencies [[`c8e7879`](https://github.com/ChronicStone/drizzle-resource/commit/c8e78797efc9bc7630b3b9b5ba91becaf9f6882a), [`5f7bb35`](https://github.com/ChronicStone/drizzle-resource/commit/5f7bb3552a893940ea9abec76b05c90b2851430f)]:
  - @drizzle-resource/core@2.0.0
