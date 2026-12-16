import { randomUUID } from "node:crypto";
import { defineRelations, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { bigint, boolean, integer, pgSchema, text, unique, uniqueIndex } from "drizzle-orm/pg-core";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { createQueryEngine } from "../index.js";
import type { QueryFacetRequest, QueryFilterNode, QueryRequestInput } from "../index.js";

const connectionString = process.env.TEST_DATABASE_URL;
const namespace = pgSchema(`resource_test_${randomUUID().replaceAll("-", "")}`);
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
const keys = namespace.table(
  "keys",
  {
    id: integer().primaryKey(),
    code: text().notNull(),
    region: text().notNull(),
    stable: text().notNull().unique(),
    indexed: text().notNull(),
    active: boolean().notNull(),
  },
  (table) => [
    unique().on(table.code, table.region),
    uniqueIndex().on(table.indexed),
    uniqueIndex()
      .on(table.code)
      .where(sql`${table.active}`),
  ],
);
const lookups = namespace.table("lookups", {
  id: integer().primaryKey(),
  code: text().notNull(),
  region: text().notNull(),
  stable: text().notNull(),
  indexed: text().notNull(),
});
const tokens = namespace.table("tokens", {
  id: bigint("token_id", { mode: "bigint" }).primaryKey(),
});
const schema = { items, categories, tags, keys, lookups, tokens };
const relations = defineRelations(schema, (r) => ({
  items: {
    category: r.one.categories({ from: r.items.categoryId, to: r.categories.id }),
    tags: r.many.tags({ from: r.items.id, to: r.tags.itemId }),
  },
  lookups: {
    composite: r.one.keys({
      from: [r.lookups.code, r.lookups.region],
      to: [r.keys.code, r.keys.region],
    }),
    byStable: r.one.keys({ from: r.lookups.stable, to: r.keys.stable }),
    byIndex: r.one.keys({ from: r.lookups.indexed, to: r.keys.indexed }),
    partial: r.one.keys({ from: r.lookups.code, to: r.keys.code }),
  },
}));
const client = new Pool({ connectionString, max: 4 });
const statements: string[] = [];
const db = drizzle({
  client,
  relations,
  logger: {
    logQuery(query) {
      statements.push(query);
    },
  },
});
const engine = createQueryEngine({ db, schema, relations });
const resource = engine.defineResource("items", {
  relations: { category: true, tags: true },
  query: {
    pagination: { maxCount: "exact", modes: ["offset", "cursor"] },
    facets: { allowed: ["tenant", "rank", "active", "category.name", "tags.label"] },
    scope: (filters) => filters.is("tenant", "a"),
  },
});
// The same resource, with every facet in a statement of its own.
const splitResource = engine.defineResource("items", {
  relations: { category: true, tags: true },
  query: {
    pagination: { maxCount: "exact", modes: ["offset", "cursor"] },
    facets: { allowed: ["tenant", "rank", "active", "category.name", "tags.label"], splitAbove: 0 },
    scope: (filters) => filters.is("tenant", "a"),
  },
});
const request: QueryRequestInput<any> = {
  pagination: { mode: "offset", pageIndex: 1, pageSize: 2, count: "exact" },
  filters: [],
  search: { value: "", fields: [] },
  sorting: [{ key: "rank", dir: "asc" }],
};

describe.skipIf(!connectionString)("PostgreSQL query pipeline", () => {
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
    await db.execute(sql`create table ${tokens} (token_id bigint primary key)`);
    await db.insert(tokens).values([{ id: 9007199254740993n }, { id: 9007199254740995n }]);
    await db.execute(sql`create table ${keys} (
      id integer primary key, code text not null, region text not null,
      stable text not null unique, indexed text not null, active boolean not null,
      unique (code, region)
    )`);
    await db.execute(sql`create unique index on ${keys} (indexed)`);
    await db.execute(sql`create unique index on ${keys} (code) where active`);
    await db.execute(sql`create table ${lookups} (
      id integer primary key, code text not null, region text not null,
      stable text not null, indexed text not null
    )`);
    await db.insert(keys).values([
      { id: 1, code: "same", region: "a", stable: "one", indexed: "one", active: true },
      { id: 2, code: "same", region: "b", stable: "two", indexed: "two", active: false },
    ]);
    await db.insert(lookups).values([
      { id: 1, code: "same", region: "a", stable: "one", indexed: "one" },
      { id: 2, code: "same", region: "b", stable: "two", indexed: "two" },
    ]);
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
      { id: 6, tenant: "b", name: "Private", rank: 3, active: true, categoryId: 1 },
    ]);
    await db.insert(tags).values([
      { id: 1, itemId: 1, label: "red" },
      { id: 2, itemId: 1, label: "red" },
      { id: 3, itemId: 1, label: "blue" },
      { id: 4, itemId: 2, label: "red" },
      { id: 5, itemId: 3, label: "blue" },
      { id: 6, itemId: 6, label: "secret" },
    ]);
    statements.length = 0;
  });

  afterAll(async () => {
    await db.execute(sql`drop schema if exists ${sql.identifier(namespace.schemaName)} cascade`);
    await client.end();
  });

  it("never removes the access scope from an exclude-self facet", async () => {
    const result = await resource.queryFacets({ request, facets: [{ key: "tenant" }] });
    expect(result.facets[0]?.options).toEqual([{ value: "a", count: 5 }]);
  });

  it("counts scoped roots and returns stable offset pages including empty deep pages", async () => {
    const first = await resource.queryIds({ request });
    expect(first.ids).toEqual([1, 2]);
    expect(first.pageInfo).toMatchObject({ rowCount: 5, hasNextPage: true });
    const last = await resource.queryIds({
      request: {
        ...request,
        pagination: {
          mode: "offset",
          pageIndex: 3,
          pageSize: 2,
          count: "exact",
        },
      },
    });
    expect(last.ids).toEqual([5]);
    expect(last.pageInfo).toMatchObject({ rowCount: 5, hasNextPage: false });
    const empty = await resource.queryIds({
      request: {
        ...request,
        pagination: {
          mode: "offset",
          pageIndex: 9,
          pageSize: 2,
          count: "exact",
        },
      },
    });
    expect(empty.ids).toEqual([]);
    expect(empty.pageInfo).toMatchObject({ rowCount: 5, hasNextPage: false });
  });

  it.each(["asc", "desc"] as const)(
    "walks cursor pages with ties and nulls in %s order",
    async (dir) => {
      const ids: unknown[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < 5; page += 1) {
        const result: Awaited<ReturnType<typeof resource.queryIds>> = await resource.queryIds({
          request: {
            ...request,
            sorting: [{ key: "rank", dir }],
            pagination: { mode: "cursor", pageSize: 2, count: "none", cursor },
          },
        });
        ids.push(...result.ids);
        expect(result.pageInfo.mode).toBe("cursor");
        if (result.pageInfo.mode !== "cursor") throw new Error("Expected cursor pagination");
        cursor = result.pageInfo.nextCursor;
        if (!cursor) break;
      }
      expect(ids).toEqual(dir === "asc" ? [1, 2, 3, 4, 5] : [5, 4, 3, 2, 1]);
    },
  );

  it("uses one indexed cursor boundary and retains ties on mixed sort directions", async () => {
    const lookup = engine.defineResource("keys", {
      query: { pagination: { maxCount: "exact", modes: ["offset", "cursor"] } },
    });
    for (const direction of ["asc", "desc"] as const) {
      const sorting: QueryRequestInput<any>["sorting"] = [
        { key: "code", dir: direction },
        { key: "id", dir: direction },
      ];
      const pagination = { mode: "cursor" as const, count: "none" as const, pageSize: 1 };
      const first = await lookup.queryIds({ request: { ...request, pagination, sorting } });
      if (first.pageInfo.mode !== "cursor") throw new Error("Expected cursor");
      const next = await lookup.queryIds({
        request: {
          ...request,
          sorting,
          pagination: { ...pagination, cursor: first.pageInfo.nextCursor },
        },
      });
      expect([...first.ids, ...next.ids]).toEqual(direction === "asc" ? [1, 2] : [2, 1]);
      expect(statements.at(-1)).toContain(direction === "asc" ? ") > (" : ") < (");
    }
    const sorting: QueryRequestInput<any>["sorting"] = [
      { key: "code", dir: "desc" as const },
      { key: "id", dir: "asc" as const },
    ];
    const pagination = { mode: "cursor" as const, count: "none" as const, pageSize: 1 };
    const first = await lookup.queryIds({ request: { ...request, sorting, pagination } });
    if (first.pageInfo.mode !== "cursor") throw new Error("Expected cursor");
    const second = await lookup.queryIds({
      request: {
        ...request,
        sorting,
        pagination: { ...pagination, cursor: first.pageInfo.nextCursor },
      },
    });
    expect([...first.ids, ...second.ids]).toEqual([1, 2]);
    expect(statements.at(-1)).toContain(") <= (");
  });

  it("infers an exact first-page count only when a unique-key lookup is bounded by the page", async () => {
    for (const [values, expected, queries] of [
      [[], 0, 1],
      [[1, 6], 1, 1],
      [[1, 2], 2, 1],
      [[1, 2, 6], 2, 2],
      [[1, 2, 3, 6], 3, 2],
    ] as const) {
      const start = statements.length;
      const result = await resource.queryIds({
        request: {
          ...request,
          filters: [{ type: "condition", key: "id", operator: "isAnyOf", value: values }],
        },
      });
      expect(result.pageInfo).toMatchObject({ rowCount: expected, hasNextPage: expected > 2 });
      expect(statements.slice(start)).toHaveLength(queries);
      expect(statements.slice(start).some((q) => q.includes("count(*)"))).toBe(queries === 2);
    }
  });

  it("searches alternative columns on the same to-many path in one EXISTS", async () => {
    const result = await resource.queryIds({
      request: {
        ...request,
        search: { value: "red", fields: ["tags.label", "tags.id"] },
        pagination: { mode: "offset", pageIndex: 1, pageSize: 20, count: "none" },
      },
    });
    expect(result.ids).toEqual([1, 2]);
    expect(statements.at(-1)?.match(/exists \(/gu)).toHaveLength(1);
  });

  it("skips impossible missing counts, including when option search or a cursor hides the buckets", async () => {
    const start = statements.length;
    const result = await resource.queryFacets({
      request,
      facets: [{ key: "active", missing: true, limit: 1, cursor: "9", search: "true" }],
    });
    expect(result.facets[0]).toMatchObject({ options: [], missing: 0 });
    expect(statements.slice(start)).toHaveLength(1);
  });

  it("weights repeated keys before joining, preserves duplicate labels and ignores absent relations", async () => {
    const report = engine.defineResource("items", {
      query: { pagination: { maxCount: "exact" } },
      relations: { category: true },
      summary: (t) => ({ rows: sql<number>`count(${t.id})`.mapWith(Number) }),
    });
    await expect(
      db.transaction(async (tx) => {
        await tx.execute(sql`insert into ${categories} values (3,'Alpha')`);
        await tx.execute(
          sql`insert into ${items} select n,'a','extra',1,true,case n%4 when 0 then null when 1 then 99 when 2 then 1 else 3 end from generate_series(100, 10099) n`,
        );
        await tx.execute(sql`analyze ${items}`);
        const input: QueryRequestInput<any> & { facets: QueryFacetRequest<any>[] } = {
          ...request,
          facets: [{ key: "category.name", missing: true, limit: 1 }],
        };
        const ordinary = await report.query({ db: tx, request: input });
        const start = statements.length;
        const weighted = await report.query({ db: tx, request: input, summary: true });
        expect(weighted.facets).toEqual(ordinary.facets);
        expect(weighted.facets?.[0]).toMatchObject({
          options: [{ value: "Alpha", count: 5003 }],
          missing: 5001,
          total: 2,
          nextCursor: "1",
        });
        expect(statements.slice(start).some((q) => q.includes("facet_weights"))).toBe(true);
        const filtered = await report.query({
          db: tx,
          request: {
            ...input,
            filters: [{ type: "condition", key: "id", operator: "gte", value: 100 }],
          },
          summary: true,
        });
        expect(filtered.facets?.[0]).toMatchObject({ missing: 5000 });
        const grouped = { ...input, facets: [...input.facets, { key: "category.id", limit: 2 }] };
        const reference = await report.query({ db: tx, request: grouped });
        const groupStart = statements.length;
        expect((await report.query({ db: tx, request: grouped, summary: true })).facets).toEqual(
          reference.facets,
        );
        expect(
          statements
            .slice(groupStart)
            .some((q) => q.includes("facet_weights") && q.includes("grouping sets")),
        ).toBe(true);
        await tx.execute(sql`update ${items} set "categoryId"=id`);
        await tx.execute(sql`analyze ${items}`);
        // Column statistics are cached per database for five minutes: an engine on another
        // database object reads the new ones.
        const reread = createQueryEngine({
          db: drizzle({ client, relations }),
          schema,
          relations,
        }).defineResource("items", {
          query: { pagination: { maxCount: "exact" } },
          relations: { category: true },
          summary: (t) => ({ rows: sql<number>`count(${t.id})`.mapWith(Number) }),
        });
        const uniqueStart = statements.length;
        await reread.query({ db: tx, request: grouped, summary: true });
        expect(statements.slice(uniqueStart).some((q) => q.includes("facet_weights"))).toBe(false);
        tx.rollback();
      }),
    ).rejects.toThrow("Rollback");
  });

  describe("isEmpty / isNotEmpty", () => {
    async function ids(filters: QueryRequestInput<any>["filters"]) {
      const result = await resource.queryIds({
        request: {
          ...request,
          filters,
          sorting: [],
          pagination: { ...request.pagination!, pageSize: 50 },
        },
      });
      return result.ids;
    }
    const empty = (
      key: string,
      operator: "isEmpty" | "isNotEmpty" = "isEmpty",
    ): QueryFilterNode<any> => ({ type: "condition", key, operator, value: null });

    it("matches a null column, a missing to-one relation and no to-many row", async () => {
      expect([
        await ids([empty("rank")]),
        await ids([empty("rank", "isNotEmpty")]),
        await ids([empty("category.name")]),
        await ids([empty("category.name", "isNotEmpty")]),
        await ids([empty("tags.label")]),
        await ids([empty("tags.label", "isNotEmpty")]),
      ]).toEqual([[4, 5], [1, 2, 3], [4], [1, 2, 3, 5], [4, 5], [1, 2, 3]]);
    });

    it("keeps rows without the relation when OR-ed with a value on the same relation", async () => {
      const or = (key: string, value: string) =>
        [
          {
            type: "group",
            combinator: "or",
            children: [{ type: "condition", key, operator: "isAnyOf", value: [value] }, empty(key)],
          },
        ] as QueryRequestInput<any>["filters"];
      const not = (key: string, value: string) =>
        [
          {
            type: "group",
            combinator: "and",
            children: [
              { type: "condition", key, operator: "isNot", value: [value] },
              empty(key, "isNotEmpty"),
            ],
          },
        ] as QueryRequestInput<any>["filters"];
      expect([
        await ids(or("category.name", "Alpha")),
        await ids(or("tags.label", "blue")),
        await ids(not("category.name", "Alpha")),
        await ids(not("tags.label", "red")),
      ]).toEqual([[1, 2, 4], [1, 3, 4, 5], [3, 5], [3]]);
    });

    it("applies every isNot value, and reads isNot on a to-many path as « has none of them »", async () => {
      const not = (key: string, value: unknown[]) =>
        [{ type: "condition", key, operator: "isNot", value }] as QueryRequestInput<any>["filters"];
      expect([
        await ids(not("name", ["One", "Two"])),
        await ids(not("tags.label", ["red"])),
        await ids(not("tags.label", ["red", "blue"])),
        await ids(not("category.name", ["Alpha", "Beta"])),
      ]).toEqual([[3, 4, 5], [3, 4, 5], [4, 5], []]);
    });

    it("keeps rows without an optional to-one relation when sorting on it", async () => {
      const sorted = (filters: QueryRequestInput<any>["filters"]) =>
        resource.queryIds({
          request: {
            ...request,
            filters,
            sorting: [{ key: "category.name", dir: "asc" }],
            pagination: { ...request.pagination!, pageSize: 50 },
          },
        });
      const all = await sorted([]);
      const uncategorized = await sorted([empty("category.name")]);
      const facets = await resource.queryFacets({
        request: { ...request, sorting: [{ key: "category.name", dir: "asc" }] },
        facets: [{ key: "category.name", missing: true }],
      });
      expect([
        [...all.ids].sort(),
        all.pageInfo.mode === "offset" ? all.pageInfo.rowCount : null,
        uncategorized.ids,
        uncategorized.pageInfo.mode === "offset" ? uncategorized.pageInfo.rowCount : null,
        facets.facets[0]?.missing,
      ]).toEqual([[1, 2, 3, 4, 5], 5, [4], 1, 1]);
    });

    it("treats an empty string as empty on text columns", async () => {
      await expect(
        db.transaction(async (tx) => {
          await tx.insert(items).values({ id: 8, tenant: "a", name: "", rank: 9, active: true });
          const result = await resource.queryIds({
            db: tx,
            request: { ...request, filters: [empty("name")], sorting: [] },
          });
          expect(result.ids).toEqual([8]);
          tx.rollback();
        }),
      ).rejects.toThrow("Rollback");
    });

    it("counts the facet missing bucket only when asked, within the access scope", async () => {
      const result = await resource.queryFacets({
        request: { ...request, filters: [empty("category.name")] },
        facets: [
          { key: "category.name", missing: true },
          { key: "tags.label", missing: true },
          { key: "rank", missing: true },
          { key: "active" },
        ],
      });
      expect(result.facets.map((facet) => [facet.key, facet.missing])).toEqual([
        ["category.name", 1],
        ["tags.label", 1],
        ["rank", 1],
        ["active", undefined],
      ]);
    });
  });

  it("counts distinct roots for repeated many-relation values", async () => {
    const result = await resource.queryFacets({
      request,
      facets: [{ key: "tags.label", limit: 1 }],
    });
    expect(result.facets[0]).toEqual({
      key: "tags.label",
      status: "ok",
      options: [{ value: "blue", count: 2 }],
      nextCursor: "1",
      total: 2,
    });
    const next = await resource.queryFacets({
      request,
      facets: [{ key: "tags.label", limit: 1, cursor: "1" }],
    });
    expect(next.facets[0]?.options).toEqual([{ value: "red", count: 2 }]);
  });

  it("keeps exists filters independent of many-relation facet buckets", async () => {
    const result = await resource.queryFacets({
      request: {
        ...request,
        filters: [{ type: "condition", key: "tags.label", operator: "is", value: "red" }],
      },
      facets: [{ key: "tags.label", mode: "include-self" }],
    });
    expect(result.facets[0]?.options).toEqual([
      { value: "red", count: 2 },
      { value: "blue", count: 1 },
    ]);
  });
  it("batches compatible facets without changing types, ordering, totals or cursors", async () => {
    const requests: QueryRequestInput<any>[] = [
      request,
      { ...request, filters: [{ type: "condition", key: "rank", operator: "is", value: 1 }] },
      {
        ...request,
        filters: [
          {
            type: "group",
            combinator: "or",
            children: [
              { type: "condition", key: "rank", operator: "is", value: 1 },
              { type: "condition", key: "active", operator: "is", value: false },
            ],
          },
        ],
      },
      { ...request, search: { value: "o", fields: ["name"] } },
      { ...request, search: { value: "a", fields: ["category.name"] } },
      { ...request, filters: [{ type: "condition", key: "id", operator: "is", value: -1 }] },
    ];
    for (const current of requests) {
      for (const mode of ["include-self", "exclude-self"] as const) {
        for (const cursor of [undefined, "1", "99"]) {
          const facets = (["rank", "active", "tenant", "category.name", "tags.label"] as const).map(
            (key) => ({ key, mode, limit: 1, cursor }),
          );
          const expected = await Promise.all(
            facets.map(
              async (facet) =>
                (await resource.queryFacets({ request: current, facets: [facet] })).facets[0],
            ),
          );
          const result = await resource.queryFacets({ request: current, facets });
          expect(result.facets).toEqual(expected);
        }
      }
    }
    expect(statements.some((query) => query.includes("grouping sets"))).toBe(true);
  });

  it("answers facets the same whether they share a statement or run separately", async () => {
    const requests: QueryRequestInput<any>[] = [
      request,
      { ...request, filters: [{ type: "condition", key: "rank", operator: "is", value: 1 }] },
      { ...request, search: { value: "o", fields: ["name"] } },
      { ...request, pagination: { ...request.pagination, count: "none" } as never },
      { ...request, pagination: { ...request.pagination, count: "capped" } as never },
      { ...request, filters: [{ type: "condition", key: "id", operator: "is", value: -1 }] },
    ];
    const facetKeys = ["rank", "active", "tenant", "category.name", "tags.label"] as const;
    const groupedSets = (start: number) =>
      statements.slice(start).some((query) => query.includes("grouping sets"));
    const sharedRuns = { count: 0 };
    for (const current of requests) {
      for (const mode of ["include-self", "exclude-self"] as const) {
        for (const cursor of [undefined, "1", "99"]) {
          for (const missing of [false, true]) {
            const facets = facetKeys.map((key) => ({ key, mode, limit: 1, cursor, missing }));
            const input = { request: current, facets };
            const paged = { request: { ...current, facets } };
            const before = statements.length;
            const shared = await resource.query(paged);
            if (groupedSets(before)) sharedRuns.count += 1;
            const mid = statements.length;
            const separate = await splitResource.query(paged);
            expect(groupedSets(mid)).toBe(false);
            expect(separate).toEqual(shared);
            expect(await splitResource.queryFacets(input)).toEqual(
              await resource.queryFacets(input),
            );
          }
        }
      }
    }
    // The comparison is only meaningful when the shared resource really shared statements.
    expect(sharedRuns.count).toBeGreaterThan(0);
  });

  it("runs the exact count of a split request as a statement of its own", async () => {
    const facets = [{ key: "rank" as const }, { key: "active" as const }];
    const start = statements.length;
    const separate = await splitResource.query({ request: { ...request, facets } });
    const sent = statements.slice(start);
    expect(sent.filter((query) => /^select count\(\*\)/.test(query))).toHaveLength(1);
    expect(sent.some((query) => query.includes("grouping"))).toBe(false);
    expect(separate.pageInfo).toMatchObject({ count: "exact", rowCount: 5 });
    expect(separate).toEqual(await resource.query({ request: { ...request, facets } }));
  });

  it("keeps duplicate facets and facet searches independent", async () => {
    const facets = [
      { key: "rank" as const, limit: 1 },
      { key: "active" as const, limit: 1 },
      { key: "rank" as const, limit: 1, cursor: "1" },
      { key: "rank" as const, search: "2" },
    ];
    const expected = await Promise.all(
      facets.map(
        async (facet) => (await resource.queryFacets({ request, facets: [facet] })).facets[0],
      ),
    );
    expect((await resource.queryFacets({ request, facets })).facets).toEqual(expected);
  });

  it("pages directly through unique-key joins without materializing matching IDs", async () => {
    const start = statements.length;
    const result = await resource.queryIds({
      request: {
        ...request,
        search: { value: "alpha", fields: ["category.name"] },
      },
    });
    expect(result.ids).toEqual([1, 2]);
    expect(result.pageInfo).toMatchObject({ rowCount: 2, hasNextPage: false });
    expect(statements.slice(start).join("\n")).not.toContain("matching_ids");
    expect(statements.slice(start).join("\n")).not.toContain("distinct");
  });

  it("keeps root matches when a searched optional relation is absent", async () => {
    const result = await resource.query({
      request: {
        ...request,
        search: { value: "Four", fields: ["name", "category.name"] },
      },
    });

    expect(result.rows.map(({ id }) => id)).toEqual([4]);
    expect(result.pageInfo).toMatchObject({ rowCount: 1 });
  });

  it.each(["composite", "byStable", "byIndex"] as const)(
    "derives safe cardinality from the %s key",
    async (relation) => {
      const lookup = engine.defineResource("lookups", {
        query: { pagination: { maxCount: "exact" } },
        relations: { composite: true, byStable: true, byIndex: true },
      });
      const start = statements.length;
      const result = await lookup.queryIds({
        request: {
          ...request,
          sorting: [],
          search: { value: "same", fields: [`${relation}.code`] },
        },
      });
      expect(result.ids).toEqual([1, 2]);
      expect(result.pageInfo).toMatchObject({ rowCount: 2 });
      expect(statements.slice(start).join("\n")).not.toContain("matching_ids");
    },
  );

  it("searches a non-unique one relation without multiplying root rows", async () => {
    const lookup = engine.defineResource("lookups", {
      query: { pagination: { maxCount: "exact" } },
      relations: { partial: true },
    });
    const start = statements.length;
    const result = await lookup.queryIds({
      request: {
        ...request,
        sorting: [],
        search: { value: "same", fields: ["partial.code"] },
      },
    });
    expect(result.ids).toEqual([1, 2]);
    expect(result.pageInfo).toMatchObject({ rowCount: 2 });
    expect(statements.slice(start).join("\n")).not.toContain("matching_ids");
  });

  it("hydrates only the selected roots in their stable page order", async () => {
    const result = await resource.query({ request });
    expect(result.rows.map(({ id }) => id)).toEqual([1, 2]);
    expect(result.rows[0]?.category?.name).toBe("Alpha");
    expect(result.rows[0]?.tags).toHaveLength(3);
    expect(result.rows[1]?.tags).toHaveLength(1);
  });

  it("sorts on an optional relation without restricting rows or joining it into aggregates", async () => {
    const sorted: QueryRequestInput<any> = {
      ...request,
      sorting: [{ key: "category.name", dir: "asc" as const }],
    };
    const start = statements.length;
    const result = await resource.queryIds({ request: sorted });
    expect(result.ids).toEqual([1, 2]);
    expect(result.pageInfo).toMatchObject({ rowCount: 5 });
    const facets = await resource.queryFacets({ request: sorted, facets: [{ key: "active" }] });
    expect(facets.facets[0]?.options).toEqual([
      { value: true, count: 3 },
      { value: false, count: 2 },
    ]);
    const aggregateQueries = statements.slice(start).filter((query) => query.includes("count("));
    expect(aggregateQueries).toHaveLength(2);
    for (const query of aggregateQueries) {
      expect(query).not.toContain("exists");
      expect(query).not.toContain(" join ");
    }
  });

  it("shares exact totals with compatible facets, including empty and out-of-range pages", async () => {
    for (const pageIndex of [1, 99]) {
      const start = statements.length;
      const result = await resource.query({
        request: {
          ...request,
          pagination: { ...request.pagination, mode: "offset", pageIndex },
          facets: [{ key: "active" }, { key: "tenant" }],
        },
      });
      expect(result.pageInfo).toMatchObject({ rowCount: 5 });
      expect(result.facets?.[1]?.options).toEqual([{ value: "a", count: 5 }]);
      const aggregates = statements.slice(start).filter((query) => query.includes("count("));
      expect(aggregates).toHaveLength(1);
      expect(aggregates[0]).toContain("grouping sets");
    }
    const empty = await resource.query({
      request: {
        ...request,
        filters: [{ type: "condition", key: "id", operator: "is", value: -1 }],
        facets: [{ key: "active" }],
      },
    });
    expect(empty.rows).toEqual([]);
    expect(empty.pageInfo).toMatchObject({ rowCount: 0 });
    expect(empty.facets?.[0]?.options).toEqual([]);
  });

  it("does not reuse exclude-self totals or relation-facet membership for page counts", async () => {
    const filtered = await resource.query({
      request: {
        ...request,
        filters: [{ type: "condition", key: "active", operator: "is", value: true }],
        facets: [{ key: "active" }],
      },
    });
    expect(filtered.pageInfo).toMatchObject({ rowCount: 3 });
    expect(filtered.facets?.[0]?.options).toEqual([
      { value: true, count: 3 },
      { value: false, count: 2 },
    ]);
    const related = await resource.query({
      request: { ...request, facets: [{ key: "category.name" }] },
    });
    expect(related.pageInfo).toMatchObject({ rowCount: 5 });
    expect(related.facets?.[0]?.options).toEqual([
      { value: "Alpha", count: 2 },
      { value: "Beta", count: 2 },
    ]);
  });

  it("scans a scoped ordered selection once with bounded hydration and one exact total", async () => {
    let scopeCalls = 0;
    const scanned = engine.defineResource("items", {
      relations: { category: true },
      query: {
        pagination: { maxCount: "exact" },
        validation: { maxPageSize: 1 },
        scope: (filters) => {
          scopeCalls += 1;
          return filters.is("tenant", "a");
        },
      },
    });
    const start = statements.length;
    const ids = await scanned.scan({ request, batchSize: 2, count: "exact" }, async (batches) => {
      const result: number[] = [];
      for await (const batch of batches) {
        expect(batch.rows.length).toBeLessThanOrEqual(2);
        expect(batch.totalRows).toBe(5);
        result.push(...batch.rows.map(({ id }) => id));
      }
      return result;
    });
    expect(ids).toEqual([1, 2, 3, 4, 5]);
    expect(scopeCalls).toBe(1);
    const queries = statements.slice(start);
    expect(queries.filter((query) => query.startsWith("declare "))).toHaveLength(1);
    expect(queries.filter((query) => query.startsWith("fetch "))).toHaveLength(3);
    expect(queries.filter((query) => query.includes("count("))).toHaveLength(1);
    expect(queries.filter((query) => query.startsWith("close "))).toHaveLength(1);
    await expect(scanned.queryIds({ request })).rejects.toThrow("Page size cannot exceed 1");
  });

  it("decodes nonstandard ID columns without losing bigint precision", async () => {
    const tokenResource = engine.defineResource("tokens", {
      query: { pagination: { maxCount: "exact" } },
    });
    const ids = await tokenResource.scan({ batchSize: 1 }, async (batches) => {
      const selected: bigint[] = [];
      for await (const batch of batches) selected.push(...batch.rows.map(({ id }) => id));
      return selected;
    });
    expect(ids).toEqual([9007199254740993n, 9007199254740995n]);
  });

  it("probes trigram indexes once and preserves cross-table substring results", async () => {
    const inputs = ["One", "AlPhA", "Three", "private", "not here", "%", "_", "a"];
    const expected = [];
    for (const value of inputs) {
      expected.push(
        await resource.queryIds({
          request: { ...request, search: { value, fields: ["name", "category.name"] } },
        }),
      );
    }
    // Another test file may create the extension at the same moment.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await db.execute(sql`create extension if not exists pg_trgm`);
        break;
      } catch (error) {
        const present = await db.execute(
          sql`select 1 as present from pg_extension where extname = 'pg_trgm'`,
          "objects",
        );
        if (present.length > 0) break;
        if (attempt === 4) throw error;
      }
    }
    await db.execute(sql`create index on ${items} using gin (lower(name) gin_trgm_ops)`);
    await db.execute(sql`create index on ${categories} using gin (lower(name) gin_trgm_ops)`);
    const indexedDb = drizzle({
      client,
      relations,
      logger: {
        logQuery(query) {
          statements.push(query);
        },
      },
    });
    const indexed = createQueryEngine({ db: indexedDb, schema, relations }).defineResource(
      "items",
      {
        relations: { category: true, tags: true },
        query: { pagination: { maxCount: "exact" }, scope: (filters) => filters.is("tenant", "a") },
      },
    );
    const start = statements.length;
    for (const [index, value] of inputs.entries()) {
      const before = statements.length;
      const result = await indexed.queryIds({
        request: { ...request, search: { value, fields: ["name", "category.name"] } },
      });
      expect(result).toEqual(expected[index]);
      // No planner estimates: a probe through the trigram indexes chooses the plan.
      const ran = statements.slice(before);
      expect(ran.filter((query) => query.startsWith("explain"))).toHaveLength(0);
      expect(ran.some((query) => query.includes("count(*)") && query.includes(" union "))).toBe(
        /[\p{L}\p{N}]{3}/u.test(value),
      );
    }
    const queries = statements.slice(start);
    expect(queries.filter((query) => query.includes("pg_catalog.pg_index"))).toHaveLength(2);
    expect(queries.filter((query) => query.includes(" union "))).not.toHaveLength(0);
    expect(queries.some((query) => query.includes('"categories"."id" in (select'))).toBe(false);
    for (const value of ["One", "Alpha", "Beta"]) {
      const filtered: QueryRequestInput<any> = {
        ...request,
        filters: [
          {
            type: "condition" as const,
            key: "category.name",
            operator: "is" as const,
            value: "Beta",
          },
        ],
        search: { value, fields: ["name", "category.name"] },
      };
      expect(await indexed.queryIds({ request: filtered })).toEqual(
        await resource.queryIds({ request: filtered }),
      );
    }
  });

  it("keeps scan membership and hydrated values consistent during concurrent updates", async () => {
    try {
      const names = await resource.scan({ request, batchSize: 2 }, async (batches) => {
        const result: string[] = [];
        for await (const batch of batches) {
          if (!result.length)
            await db.update(items).set({ name: "Changed", rank: 0 }).where(eq(items.id, 3));
          result.push(...batch.rows.map(({ name }) => name));
          expect(batch.totalRows).toBeUndefined();
        }
        return result;
      });
      expect(names).toEqual(["One", "Two", "Three", "Four", "Five"]);
    } finally {
      await db.update(items).set({ name: "Three", rank: 2 }).where(eq(items.id, 3));
    }
  });

  it("releases scans on early exit, consumer failure, abort and unused iterators", async () => {
    for (const mode of ["break", "throw", "abort", "unused"] as const) {
      const controller = new AbortController();
      const start = statements.length;
      const run = resource.scan(
        { request, batchSize: 1, signal: controller.signal },
        async (batches) => {
          if (mode === "unused") return;
          for await (const batch of batches) {
            expect(batch.rows).toHaveLength(1);
            if (mode === "break") break;
            if (mode === "throw") throw new Error("Writer failed");
            controller.abort(new Error("Export cancelled"));
          }
        },
      );
      const outcome = await run.then(
        () => null,
        (error: Error) => error.message,
      );
      expect(outcome).toBe(
        { break: null, throw: "Writer failed", abort: "Export cancelled", unused: null }[mode],
      );
      expect(statements.slice(start).filter((query) => query.startsWith("close "))).toHaveLength(1);
      expect(client.waitingCount).toBe(0);
      expect(client.idleCount).toBe(client.totalCount);
    }
  });

  it("accepts an existing snapshot transaction and does not escape its lifetime", async () => {
    await db.transaction(
      async (tx) => {
        const ids = await resource.scan({ request, db: tx, batchSize: 3 }, async (batches) => {
          const result: number[] = [];
          for await (const batch of batches) result.push(...batch.rows.map(({ id }) => id));
          return result;
        });
        expect(ids).toEqual([1, 2, 3, 4, 5]);
        expect(await tx.execute(sql`select 1 as alive`, "objects")).toEqual([{ alive: 1 }]);
      },
      { isolationLevel: "repeatable read" },
    );
    await db.transaction(async (tx) => {
      await expect(resource.scan({ db: tx }, async () => undefined)).rejects.toThrow(
        "repeatable-read",
      );
    });
  });

  it("scans empty selections and deduplicates unproven filter joins", async () => {
    let calls = 0;
    await resource.scan(
      { request: { filters: [{ type: "condition", key: "id", operator: "is", value: -1 }] } },
      async (batches) => {
        for await (const batch of batches) calls += batch.rows.length;
      },
    );
    expect(calls).toBe(0);
    const lookup = engine.defineResource("lookups", {
      query: { pagination: { maxCount: "exact" } },
      relations: { partial: true },
    });
    const ids = await lookup.scan(
      { request: { search: { value: "same", fields: ["partial.code"] } }, batchSize: 1 },
      async (batches) => {
        const result: number[] = [];
        for await (const batch of batches) result.push(...batch.rows.map(({ id }) => id));
        return result;
      },
    );
    expect(ids).toEqual([1, 2]);
  });

  it("keeps optimized queries inside the per-call transaction", async () => {
    await expect(
      db.transaction(async (tx) => {
        await tx
          .insert(items)
          .values({ id: 7, tenant: "a", name: "Uncommitted", rank: 4, active: true });
        const result = await resource.queryIds({ request, db: tx });
        expect(result.pageInfo).toMatchObject({ rowCount: 6 });
        const facets = await resource.queryFacets({
          request,
          db: tx,
          facets: [{ key: "active" }, { key: "tenant" }],
        });
        expect(facets.facets[1]?.options).toEqual([{ value: "a", count: 6 }]);
        expect((await resource.queryIds({ request })).pageInfo).toMatchObject({ rowCount: 5 });
        tx.rollback();
      }),
    ).rejects.toThrow("Rollback");
    expect((await resource.queryIds({ request })).pageInfo).toMatchObject({ rowCount: 5 });
  });
});
