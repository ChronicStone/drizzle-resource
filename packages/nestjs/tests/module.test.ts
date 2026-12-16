import { randomUUID } from "node:crypto";
import { Body, Controller, Inject, Injectable, Module, Post } from "@nestjs/common";
import { FastifyAdapter } from "@nestjs/platform-fastify";
import { Test } from "@nestjs/testing";
import type { INestApplication } from "@nestjs/common";
import { defineRelations, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { integer, pgSchema, text } from "drizzle-orm/pg-core";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { createQueryEngine } from "@drizzle-resource/core";
import { requestSchema } from "../../zod/index.js";
import { DrizzleResourceModule, InjectResource, ResourceQueryPipe } from "../index.js";

const connectionString = process.env.TEST_DATABASE_URL;
const namespace = pgSchema(`nest_${randomUUID().replaceAll("-", "")}`);
const accounts = namespace.table("accounts", {
  id: integer().primaryKey(),
  org: text().notNull(),
  name: text().notNull(),
});
const schema = { accounts };
const relations = defineRelations(schema, () => ({}));

// db/engine.ts: typed at module scope, no connection.
const engine = createQueryEngine({
  db: drizzle.mock({ relations }),
  schema,
  relations,
}).withContext<{ org: string }>();

// accounts/account.resource.ts: anywhere, plain imports.
const accountsResource = engine.defineResource("accounts", {
  query: {
    pagination: { maxCount: "exact" },
    scope: (filters, context) => filters.is("org", context.org),
  },
});
const accountQuery = requestSchema(accountsResource);
// The request, typed against this resource's field paths.
type AccountRequest = typeof accountsResource.$infer.request;

// A Drizzle provider the app already has.
const DRIZZLE = Symbol("drizzle");

@Injectable()
class AccountService {
  constructor(
    @InjectResource(accountsResource) private readonly resource: typeof accountsResource,
  ) {}

  list(org: string, request: AccountRequest) {
    return this.resource.query({ request, context: { org } });
  }
}

@Controller("accounts")
class AccountController {
  constructor(@Inject(AccountService) private readonly service: AccountService) {}

  @Post("query")
  list(@Body(new ResourceQueryPipe(accountQuery)) request: AccountRequest) {
    return this.service.list("a", request);
  }

  // A function validator that throws, as `schema.parse` does.
  @Post("parsed")
  parsed(@Body(new ResourceQueryPipe((body) => accountQuery.parse(body))) request: AccountRequest) {
    return this.service.list("a", request);
  }
}

@Module({
  imports: [DrizzleResourceModule.forFeature([accountsResource])],
  providers: [AccountService],
  controllers: [AccountController],
})
class AccountsModule {}

const pool = connectionString ? new Pool({ connectionString }) : undefined;
const db = drizzle({ client: pool!, relations });

beforeAll(async () => {
  if (!pool) return;
  await db.execute(sql`create schema ${sql.identifier(namespace.schemaName)}`);
  await db.execute(
    sql`create table ${accounts} (id integer primary key, org text not null, name text not null)`,
  );
  await db.execute(
    sql`insert into ${accounts} values (1, 'a', 'ada'), (2, 'b', 'bob'), (3, 'a', 'alan')`,
  );
});

afterAll(async () => {
  if (!pool) return;
  await db.execute(sql`drop schema if exists ${sql.identifier(namespace.schemaName)} cascade`);
  await pool.end();
});

const adapters: Array<[string, () => FastifyAdapter | undefined]> = [
  ["Express", () => undefined],
  ["Fastify", () => new FastifyAdapter()],
];

describe.skipIf(!connectionString).each(adapters)(
  "DrizzleResourceModule on %s",
  (_name, adapter) => {
    let app: INestApplication;
    let url: string;

    beforeAll(async () => {
      @Module({ providers: [{ provide: DRIZZLE, useValue: db }], exports: [DRIZZLE] })
      class DrizzleModule {}
      const moduleRef = await Test.createTestingModule({
        imports: [
          DrizzleResourceModule.forRootAsync({
            engine,
            serverTiming: true,
            imports: [DrizzleModule],
            inject: [DRIZZLE],
            useFactory: (database: typeof db) => ({ db: database }),
          }),
          AccountsModule,
        ],
      }).compile();
      const platform = adapter();
      app = platform
        ? moduleRef.createNestApplication(platform)
        : moduleRef.createNestApplication();
      await app.listen(0, "127.0.0.1");
      url = await app.getUrl();
    });

    afterAll(async () => {
      await app?.close();
    });

    const post = (body: unknown, path = "query") =>
      fetch(`${url.replace("[::1]", "127.0.0.1")}/accounts/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    it("queries through an injected resource, scoped by the context the service passes", async () => {
      const response = await post({
        pagination: { mode: "offset", pageIndex: 1, pageSize: 10, count: "exact" },
        sorting: [{ key: "id", dir: "asc" }],
      });
      expect(response.status).toBe(201);
      const body = await response.json();
      expect(body.rows.map((row: { name: string }) => row.name)).toEqual(["ada", "alan"]);
      expect(body.pageInfo).toMatchObject({ count: "exact", rowCount: 2 });
    });

    it("writes the time each stage took in a Server-Timing header", async () => {
      const response = await post({ pagination: { mode: "offset", pageIndex: 1, pageSize: 10 } });
      expect(response.headers.get("server-timing")).toMatch(/(^|, )ids;dur=[\d.]+/);
      expect(response.headers.get("server-timing")).toMatch(/(^|, )rows;dur=[\d.]+/);
    });

    it("answers 400 with the path of every issue for a bad body, never 500", async () => {
      const response = await post({
        pagination: { mode: "offset", pageIndex: 0, pageSize: 10 },
        sorting: [{ key: "secret", dir: "asc" }],
      });
      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.message).toBe("Invalid list request");
      expect(body.issues.map((issue: { path: string }) => issue.path)).toEqual(
        expect.arrayContaining(["pagination.pageIndex"]),
      );
    });

    it("answers 400 too when a function validator throws its issues", async () => {
      const response = await post(
        { pagination: { mode: "offset", pageIndex: 0, pageSize: 10 } },
        "parsed",
      );
      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.issues.map((issue: { path: string }) => issue.path)).toContain(
        "pagination.pageIndex",
      );
    });
  },
);

describe("ResourceQueryPipe", () => {
  it("rethrows an error that is not a validation error", async () => {
    const broken = new Error("boom");
    await expect(
      new ResourceQueryPipe(() => {
        throw broken;
      }).transform({}),
    ).rejects.toBe(broken);
    const empty = Object.assign(new Error("no issues"), { issues: [] });
    await expect(new ResourceQueryPipe(() => Promise.reject(empty)).transform({})).rejects.toBe(
      empty,
    );
  });
});
