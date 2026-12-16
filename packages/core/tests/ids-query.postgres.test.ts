import { randomUUID } from "node:crypto";
import { count, defineRelations, eq, exists, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { boolean, integer, pgSchema, text } from "drizzle-orm/pg-core";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, expectTypeOf, it } from "vite-plus/test";

import { createQueryEngine } from "../index.js";
import type { QueryIdsSubquery, QueryRequestInput } from "../index.js";

const connectionString = process.env.TEST_DATABASE_URL;
const namespace = pgSchema(`ids_query_${randomUUID().replaceAll("-", "")}`);
const categories = namespace.table("categories", {
  id: integer().primaryKey(),
  name: text().notNull(),
});
const items = namespace.table("items", {
  id: integer().primaryKey(),
  tenant: text().notNull(),
  name: text().notNull(),
  rank: integer(),
  active: boolean().notNull(),
  categoryId: integer(),
});
const tags = namespace.table("tags", {
  id: integer().primaryKey(),
  itemId: integer().notNull(),
  label: text().notNull(),
});
const schema = { items, categories, tags };
const relations = defineRelations(schema, (r) => ({
  items: {
    category: r.one.categories({ from: r.items.categoryId, to: r.categories.id }),
    tags: r.many.tags({ from: r.items.id, to: r.tags.itemId }),
  },
}));
const client = new Pool({ connectionString, max: 4 });
const db = drizzle({ client, relations });
const engine = createQueryEngine({ db, schema, relations });
const resource = engine.defineResource("items", {
  relations: { category: true, tags: true },
  query: {
    pagination: { maxCount: "exact", modes: ["offset", "cursor"] },
    scope: (filters, context: { tenant?: string }) => filters.is("tenant", context?.tenant ?? "a"),
  },
});

function request(overrides: Partial<QueryRequestInput<any>> = {}): QueryRequestInput<any> {
  return {
    pagination: { mode: "offset", pageIndex: 1, pageSize: 100, count: "none" },
    filters: [],
    search: { value: "", fields: [] },
    sorting: [{ key: "rank", dir: "desc" }],
    ...overrides,
  };
}

/** The IDs the embedded statement matches, read through the caller's own query. */
async function embeddedIds(input: QueryRequestInput<any>, context?: { tenant?: string }) {
  const rows = await db
    .select({ id: items.id })
    .from(items)
    .where(inArray(items.id, resource.idsQuery({ request: input, context })));
  return rows.map((row) => row.id).sort((a, b) => a - b);
}

async function loadedIds(input: QueryRequestInput<any>, context?: { tenant?: string }) {
  const response = await resource.queryIds({ request: input, context });
  return [...response.ids].sort((a, b) => a - b);
}

describe.skipIf(!connectionString)("resource.idsQuery", () => {
  beforeAll(async () => {
    await db.execute(sql`create schema ${sql.identifier(namespace.schemaName)}`);
    await db.execute(sql`create table ${categories} (id integer primary key, name text not null)`);
    await db.execute(sql`create table ${items} (
      id integer primary key, tenant text not null, name text not null,
      rank integer, active boolean not null, "categoryId" integer
    )`);
    await db.execute(sql`create table ${tags} (
      id integer primary key, "itemId" integer not null, label text not null
    )`);
    await db.insert(categories).values([
      { id: 1, name: "Alpha" },
      { id: 2, name: "Beta" },
    ]);
    await db.insert(items).values([
      { id: 1, tenant: "a", name: "One", rank: 1, active: true, categoryId: 1 },
      { id: 2, tenant: "a", name: "Two", rank: 1, active: true, categoryId: 1 },
      { id: 3, tenant: "a", name: "Three", rank: 2, active: false, categoryId: 2 },
      { id: 4, tenant: "a", name: "Four", rank: null, active: false, categoryId: null },
      { id: 5, tenant: "a", name: "Five", rank: null, active: true, categoryId: 2 },
      { id: 6, tenant: "b", name: "Private one", rank: 3, active: true, categoryId: 1 },
      { id: 7, tenant: "b", name: "Private two", rank: 4, active: false, categoryId: 2 },
    ]);
    await db.insert(tags).values([
      { id: 1, itemId: 1, label: "red" },
      { id: 2, itemId: 1, label: "red" },
      { id: 3, itemId: 1, label: "blue" },
      { id: 4, itemId: 2, label: "red" },
      { id: 5, itemId: 3, label: "blue" },
      { id: 6, itemId: 6, label: "red" },
    ]);
  });

  afterAll(async () => {
    await db.execute(sql`drop schema if exists ${sql.identifier(namespace.schemaName)} cascade`);
    await client.end();
  });

  const cases: Array<[string, QueryRequestInput<any>, number[]]> = [
    ["no filter", request(), [1, 2, 3, 4, 5]],
    [
      "a root filter",
      request({ filters: [{ type: "condition", key: "active", operator: "is", value: true }] }),
      [1, 2, 5],
    ],
    [
      "a filter through a to-many relation",
      request({
        filters: [{ type: "condition", key: "tags.label", operator: "is", value: "red" }],
      }),
      [1, 2],
    ],
    [
      "an or group across a relation",
      request({
        filters: [
          {
            type: "group",
            combinator: "or",
            children: [
              { type: "condition", key: "category.name", operator: "is", value: "Beta" },
              { type: "condition", key: "rank", operator: "isEmpty", value: null },
            ],
          },
        ],
      }),
      [3, 4, 5],
    ],
    ["a root search", request({ search: { value: "o", fields: ["name"] } }), [1, 2, 4]],
    [
      "a search through a relation",
      request({ search: { value: "alp", fields: ["category.name"] } }),
      [1, 2],
    ],
    [
      "an exclusion list",
      request({ filters: [{ type: "condition", key: "id", operator: "isNot", value: [1, 3] }] }),
      [2, 4, 5],
    ],
    [
      "filters, search and exclusions together",
      request({
        filters: [
          { type: "condition", key: "active", operator: "is", value: true },
          { type: "condition", key: "id", operator: "isNot", value: [2] },
        ],
        search: { value: "e", fields: ["name"] },
      }),
      [1, 5],
    ],
  ];

  it.each(cases)("matches queryIds for %s", async (_label, input, expected) => {
    const loaded = await loadedIds(input);
    expect(loaded).toEqual(expected);
    expect(await embeddedIds(input)).toEqual(loaded);
  });

  it("applies the scope from the context and never widens it", async () => {
    expect(await embeddedIds(request(), { tenant: "b" })).toEqual([6, 7]);
    expect(await embeddedIds(request(), { tenant: "b" })).toEqual(
      await loadedIds(request(), { tenant: "b" }),
    );
    // A request filter on the scoped column cannot reach another tenant's rows.
    const otherTenant = request({
      filters: [{ type: "condition", key: "tenant", operator: "is", value: "b" }],
    });
    expect(await embeddedIds(otherTenant)).toEqual([]);
    // The tenant "b" item tagged red stays out of tenant "a"'s selection.
    const red = request({
      filters: [{ type: "condition", key: "tags.label", operator: "is", value: "red" }],
    });
    expect(await embeddedIds(red)).toEqual([1, 2]);
    expect(resource.idsQuery({ request: request() }).toSQL().params).toContain("a");
  });

  it("ignores sorting and pagination", async () => {
    const statement = resource
      .idsQuery({
        request: request({
          pagination: { mode: "offset", pageIndex: 3, pageSize: 1, count: "exact" },
          sorting: [{ key: "category.name", dir: "asc" }],
        }),
      })
      .toSQL().sql;
    expect(statement).not.toMatch(/order by|limit|offset/i);
    expect(statement).not.toContain("categories");
  });

  it("returns each root once, even through a to-many filter", async () => {
    const ids = resource
      .idsQuery({
        request: request({
          filters: [{ type: "condition", key: "tags.label", operator: "is", value: "red" }],
        }),
      })
      .as("ids");
    const rows = await db.select({ id: ids.id }).from(ids);
    expect(rows.map((row) => row.id).sort()).toEqual([1, 2]);
  });

  it("feeds an aggregate grouped by a column, a CTE and an exists", async () => {
    const selection = request({ search: { value: "o", fields: ["name"] } });
    const byActive = await db
      .select({ active: items.active, total: count() })
      .from(items)
      .where(inArray(items.id, resource.idsQuery({ request: selection })))
      .groupBy(items.active)
      .orderBy(items.active);
    expect(byActive).toEqual([
      { active: false, total: 1 },
      { active: true, total: 2 },
    ]);

    const matching = db.$with("matching").as(resource.idsQuery({ request: selection }));
    const tagged = await db
      .with(matching)
      .select({ label: tags.label, total: count() })
      .from(tags)
      .innerJoin(matching, eq(matching.id, tags.itemId))
      .groupBy(tags.label)
      .orderBy(tags.label);
    expect(tagged).toEqual([
      { label: "blue", total: 1 },
      { label: "red", total: 3 },
    ]);

    const categoriesInSelection = await db
      .select({ id: categories.id })
      .from(categories)
      .where(
        exists(
          db
            .select({ one: sql`1` })
            .from(items)
            .where(
              sql`${items.categoryId} = ${categories.id} and ${inArray(
                items.id,
                resource.idsQuery({ request: selection }),
              )}`,
            ),
        ),
      );
    expect(categoriesInSelection).toEqual([{ id: 1 }]);
  });

  it("is typed as an id subquery without a where to overwrite", () => {
    const ids = resource.idsQuery({ request: request() });
    expectTypeOf(ids._.result).toEqualTypeOf<Array<{ id: number }>>();
    expectTypeOf(ids.as("ids").id).toHaveProperty("_");
    expectTypeOf(ids).toExtend<QueryIdsSubquery>();
    // @ts-expect-error the scope lives in the statement's where clause
    void ids.where;
  });

  it("exposes no builder method that could replace the scope at runtime", () => {
    const ids = resource.idsQuery({ request: request() }) as unknown as Record<string, unknown>;
    expect(Object.keys(ids).sort()).toEqual(["_", "as", "getSQL", "getSelectedFields", "toSQL"]);
    expect("where" in ids || "leftJoin" in ids || "limit" in ids || "$dynamic" in ids).toBe(false);
    expect(Object.isFrozen(ids)).toBe(true);
  });

  it("keeps the scope when a caller tampers with what the statement exposes", async () => {
    const ids = resource.idsQuery({ request: request() });
    const exposed = ids as unknown as {
      _: Record<string, unknown>;
      getSelectedFields(): Record<string, unknown>;
    };
    expect(Object.keys(exposed._)).toEqual(["selectedFields"]);
    expect(() => {
      "use strict";
      exposed._.config = { where: undefined };
    }).toThrow(TypeError);
    expect(() => {
      exposed.getSelectedFields().id = items.tenant;
    }).toThrow(TypeError);
    expect(ids.toSQL().params).toContain("a");
    const rows = await db.select({ id: items.id }).from(items).where(inArray(items.id, ids));
    expect(rows.map((row) => row.id).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
  });

  it("works as a bare exists and as a named subquery", async () => {
    const selection = request({
      filters: [{ type: "condition", key: "active", operator: "is", value: true }],
    });
    const [{ found }] = await db
      .select({ found: sql<boolean>`${exists(resource.idsQuery({ request: selection }))}` })
      .from(sql`(select 1) as one`);
    expect(found).toBe(true);
    const named = resource.idsQuery({ request: selection }).as("named");
    const rows = await db
      .select({ name: items.name })
      .from(items)
      .innerJoin(named, eq(named.id, items.id))
      .orderBy(items.id);
    expect(rows.map((row) => row.name)).toEqual(["One", "Two", "Five"]);
  });

  it("validates the request as queryIds does", () => {
    expect(() =>
      resource.idsQuery({
        request: request({
          filters: [{ type: "condition", key: "unknown", operator: "is", value: 1 }],
        }),
      }),
    ).toThrow(/Unknown filter field "unknown"/);
  });

  it("refuses a resource with a custom ids or query strategy", () => {
    const customIds = engine.defineResource("items", {
      strategy: {
        ids: async () => ({ ids: [], pageInfo: { mode: "offset" } as any }),
      },
    });
    expect(() => customIds.idsQuery({ request: request() })).toThrow(
      /custom query or ids strategy/,
    );
    const customQuery = engine.defineResource("items", {
      strategy: {
        query: async () => ({ rows: [], pageInfo: { mode: "offset" } as any }),
      },
    });
    expect(() => customQuery.idsQuery({ request: request() })).toThrow(
      /custom query or ids strategy/,
    );
  });
});
