import { defineRelations } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { boolean, integer, PgDialect, pgEnum, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { Pool } from "pg";
import { describe, expect, it } from "vite-plus/test";

import { createQueryEngine } from "../index.js";
import type { QueryRequestInput } from "../index.js";

const status = pgEnum("record_status", ["draft", "published", "archived"]);
const owners = pgTable("owners", { id: uuid().primaryKey(), name: text().notNull() });
const records = pgTable("records", {
  id: uuid().primaryKey(),
  code: integer().notNull(),
  active: boolean().notNull(),
  status: status().notNull(),
  name: text().notNull(),
  ownerId: uuid().notNull(),
});
const documents = pgTable("documents", { id: text().primaryKey(), title: text().notNull() });
const schema = { owners, records, documents };
const relations = defineRelations(schema, (r) => ({
  records: { owner: r.one.owners({ from: r.records.ownerId, to: r.owners.id }) },
}));
// A pool that never connects: the statements are only built.
const db = drizzle({ client: new Pool(), relations });
const engine = createQueryEngine({ db, schema, relations });
const dialect = new PgDialect();

/** The search predicate the engine builds, as SQL text and parameters. */
async function whereOf(search: { value: string; fields: string[] }) {
  let built: SQL | undefined;
  const resource = engine.defineResource("records", {
    relations: { owner: true },
    query: {
      pagination: { maxCount: "exact" },
      search: { allowed: ["id", "code", "active", "status", "name", "owner.id", "owner.name"] },
    },
    strategy: {
      ids: async ({ request, utils }) => {
        built = utils.compileSearch(request.search);
        return {
          ids: [],
          pageInfo: {
            mode: "offset",
            pageIndex: 1,
            pageSize: 10,
            hasNextPage: false,
            count: "none",
            rowCount: null,
          },
        };
      },
    },
  });
  const request: QueryRequestInput<any> = {
    pagination: { mode: "offset", pageIndex: 1, pageSize: 10, count: "none" },
    filters: [],
    sorting: [],
    search,
  };
  await resource.query({ request });
  return built ? dialect.sqlToQuery(built) : undefined;
}

const fullUuid = "0f8fad5b-d9cb-469f-a165-70867728950e";

describe("search pruned by column type", () => {
  it("matches nothing when no searched column can hold the term", async () => {
    const where = await whereOf({ value: "zzz", fields: ["id", "code", "active", "status"] });
    expect(where!.sql).toBe("false");
  });

  it("keeps the substring test on the text columns and drops the others", async () => {
    const where = await whereOf({ value: "zzz", fields: ["id", "code", "name"] });
    expect(where!.sql).toBe('lower("records"."name") like $1');
    expect(where!.params).toEqual(["%zzz%"]);
  });

  it("looks up a whole UUID by equality, so its index answers", async () => {
    const where = await whereOf({ value: fullUuid.toUpperCase(), fields: ["id", "name"] });
    expect(where!.sql).toBe('(("records"."id" = $1) or (lower("records"."name") like $2))');
    expect(where!.params[0]).toBe(fullUuid);
  });

  it("keeps a substring test for part of a UUID, and drops terms a UUID cannot contain", async () => {
    expect((await whereOf({ value: "70867728", fields: ["id"] }))!.sql).toBe(
      'lower(cast("records"."id" as text)) like $1',
    );
    expect((await whereOf({ value: "70867728g", fields: ["id"] }))!.sql).toBe("false");
    expect((await whereOf({ value: `${fullUuid}0`, fields: ["id"] }))!.sql).toBe("false");
  });

  it("drops integers for terms that are not digits after an optional minus", async () => {
    expect((await whereOf({ value: "-12", fields: ["code"] }))!.sql).toBe(
      'lower(cast("records"."code" as text)) like $1',
    );
    expect((await whereOf({ value: "1-2", fields: ["code"] }))!.sql).toBe("false");
    expect((await whereOf({ value: "12a", fields: ["code"] }))!.sql).toBe("false");
  });

  it("turns a boolean search into the values it names", async () => {
    expect((await whereOf({ value: "TRU", fields: ["active"] }))!.sql).toBe(
      '"records"."active" = true',
    );
    expect((await whereOf({ value: "als", fields: ["active"] }))!.sql).toBe(
      '"records"."active" = false',
    );
    expect((await whereOf({ value: "e", fields: ["active"] }))!.sql).toBe(
      '("records"."active" is not null)',
    );
    expect((await whereOf({ value: "yes", fields: ["active"] }))!.sql).toBe("false");
  });

  it("turns an enum search into the labels that contain it", async () => {
    const one = await whereOf({ value: "ARCH", fields: ["status"] });
    expect(one!.sql).toBe('"records"."status" = $1');
    expect(one!.params).toEqual(["archived"]);
    const many = await whereOf({ value: "d", fields: ["status"] });
    expect(many!.sql).toBe('"records"."status" in ($1, $2, $3)');
    expect(many!.params).toEqual(["draft", "published", "archived"]);
    expect((await whereOf({ value: "zz", fields: ["status"] }))!.sql).toBe("false");
  });

  it("respects LIKE wildcards while still pruning columns ruled out by literal characters", async () => {
    // Email with `_`: `@` and non-hex letters rule out UUID, int, boolean, and enum.
    const email = await whereOf({
      value: "alice_smith@example.com",
      fields: ["id", "code", "active", "status", "name"],
    });
    expect(email!.sql).toBe('lower("records"."name") like $1');

    // `a_b` can still match a UUID (`_` matches a hex digit or `-`), but not an integer or boolean.
    const uuidWildcard = await whereOf({ value: "a_b", fields: ["id", "code", "active"] });
    expect(uuidWildcard!.sql).toBe('lower(cast("records"."id" as text)) like $1');

    // `1_2` can match both UUID and integer, not boolean.
    const intWildcard = await whereOf({ value: "1_2", fields: ["id", "code", "active"] });
    expect(intWildcard!.sql).toContain('cast("records"."id" as text)');
    expect(intWildcard!.sql).toContain('cast("records"."code" as text)');
    expect(intWildcard!.sql).not.toContain("active");

    // Wildcard patterns over finite domains (boolean, enum) still resolve to exact values.
    expect((await whereOf({ value: "t_ue", fields: ["active"] }))!.sql).toBe(
      '"records"."active" = true',
    );
    expect((await whereOf({ value: "a_ch", fields: ["status"] }))!.sql).toBe(
      '"records"."status" = $1',
    );

    // Trailing `\` escapes the closing `%`, requiring a literal `%` that none of these types hold.
    expect((await whereOf({ value: "\\", fields: ["id", "code", "active", "status"] }))!.sql).toBe(
      "false",
    );
  });

  it("looks up a related row's whole UUID by equality inside its EXISTS", async () => {
    const where = await whereOf({ value: fullUuid, fields: ["name", "owner.id"] });
    expect(where!.sql).toContain('"owners"."id" = $');
    expect(where!.sql).not.toContain('cast("owners"."id" as text)');
  });
});

describe("findById", () => {
  it("compares a text primary key as stored, never through lower()", async () => {
    let built: SQL | undefined;
    const resource = engine.defineResource("documents", {
      query: { pagination: { maxCount: "exact" } },
      strategy: {
        ids: async ({ request, utils }) => {
          built = utils.buildWhereClause(request);
          return {
            ids: [],
            pageInfo: {
              mode: "offset",
              pageIndex: 1,
              pageSize: 1,
              hasNextPage: false,
              count: "none",
              rowCount: null,
            },
          };
        },
      },
    });
    expect(await resource.findById({ id: "Doc-ABC" })).toBeNull();
    const where = dialect.sqlToQuery(built!);
    expect(where.sql).toBe('"documents"."id" = $1');
    expect(where.params).toEqual(["Doc-ABC"]);
  });

  it("keeps the case-insensitive comparison of an ordinary id filter", async () => {
    let built: SQL | undefined;
    const resource = engine.defineResource("documents", {
      query: { pagination: { maxCount: "exact" } },
      strategy: {
        ids: async ({ request, utils }) => {
          built = utils.buildWhereClause(request);
          return {
            ids: [],
            pageInfo: {
              mode: "offset",
              pageIndex: 1,
              pageSize: 10,
              hasNextPage: false,
              count: "none",
              rowCount: null,
            },
          };
        },
      },
    });
    await resource.query({
      request: {
        pagination: { mode: "offset", pageIndex: 1, pageSize: 10, count: "none" },
        filters: [{ type: "condition", key: "id", operator: "is", value: "Doc-ABC" }],
        sorting: [],
        search: { value: "", fields: [] },
      },
    });
    expect(dialect.sqlToQuery(built!).sql).toBe('lower("documents"."id") = $1');
  });
});
