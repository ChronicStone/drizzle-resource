import { randomUUID } from "node:crypto";
import { defineRelations, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { integer, pgSchema, text } from "drizzle-orm/pg-core";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { createQueryEngine } from "../index.js";
import type { QuerySortNulls } from "../index.js";

const connectionString = process.env.TEST_DATABASE_URL;
const namespace = pgSchema(`dx_upgrades_${randomUUID().replaceAll("-", "")}`);
const people = namespace.table("people", {
  id: integer().primaryKey(),
  tenant: text().notNull(),
  name: text().notNull(),
  rank: integer(),
});
const pets = namespace.table("pets", {
  id: integer().primaryKey(),
  personId: integer().notNull(),
  label: text().notNull(),
});
const schema = { people, pets };
const relations = defineRelations(schema, (r) => ({
  people: { pets: r.many.pets({ from: r.people.id, to: r.pets.personId }) },
  pets: { person: r.one.people({ from: r.pets.personId, to: r.people.id, optional: false }) },
}));
const client = new Pool({ connectionString, max: 4 });
const db = drizzle({ client, relations });
const engine = createQueryEngine({ db, schema, relations }).withContext<{ role?: string }>();

const rows = [
  { id: 1, tenant: "a", name: "Ada", rank: 3 },
  { id: 2, tenant: "a", name: "Bob", rank: null },
  { id: 3, tenant: "a", name: "Cy", rank: 1 },
  { id: 4, tenant: "a", name: "Di", rank: null },
  { id: 5, tenant: "a", name: "Ed", rank: 2 },
  { id: 6, tenant: "a", name: "Flo", rank: 3 },
  { id: 7, tenant: "a", name: "Gus", rank: null },
  { id: 8, tenant: "a", name: "Hal", rank: 1 },
  { id: 9, tenant: "b", name: "Ivy", rank: null },
];
const tenantA = rows.filter((row) => row.tenant === "a");

/** The order Postgres must return: nulls where asked, then rank, then the id tie-breaker. */
function expected(dir: "asc" | "desc", nulls: QuerySortNulls) {
  const sign = dir === "asc" ? 1 : -1;
  return [...tenantA]
    .sort((left, right) => {
      if (left.rank === null || right.rank === null) {
        if (left.rank === right.rank) return sign * (left.id - right.id);
        return (left.rank === null) === (nulls === "first") ? -1 : 1;
      }
      return sign * (left.rank - right.rank) || sign * (left.id - right.id);
    })
    .map((row) => row.id);
}

function sortedResource(nulls: QuerySortNulls) {
  return engine.defineResource("people", {
    query: {
      pagination: { modes: ["offset", "cursor"] },
      sort: { nulls: { rank: nulls } },
      scope: (f) => f.is("tenant", "a"),
    },
  });
}

const guarded = engine.defineResource("people", {
  relations: { pets: true },
  views: {
    list: { select: { id: true, name: true } },
    detail: { select: { id: true, name: true, rank: true, pets: { select: { label: true } } } },
    client: { select: { id: true, name: true }, queryable: "selected" },
  },
  defaultView: { query: "list", findById: "detail" },
  query: {
    pagination: { modes: ["offset", "cursor"] },
    facets: { allowed: ["name", "rank"] },
    scope: (f) => f.is("tenant", "a"),
    access: (context) => (context?.role === "admin" ? undefined : { view: "client" }),
  },
});

describe.skipIf(!connectionString)("DX upgrades on Postgres", () => {
  beforeAll(async () => {
    await db.execute(sql`create schema ${sql.identifier(namespace.schemaName)}`);
    await db.execute(sql`create table ${people} (
      id integer primary key, tenant text not null, name text not null, rank integer
    )`);
    await db.execute(sql`create table ${pets} (
      id integer primary key, "personId" integer not null, label text not null
    )`);
    await db.insert(people).values(rows);
    await db.insert(pets).values([
      { id: 1, personId: 1, label: "Rex" },
      { id: 2, personId: 1, label: "Tom" },
    ]);
  });

  afterAll(async () => {
    await db.execute(sql`drop schema if exists ${sql.identifier(namespace.schemaName)} cascade`);
    await client.end();
  });

  describe("sort.nulls", () => {
    const combinations = (["asc", "desc"] as const).flatMap((dir) =>
      (["first", "last"] as const).map((nulls) => [dir, nulls] as const),
    );

    it.each(combinations)("orders %s with nulls %s on offset pages", async (dir, nulls) => {
      const response = await sortedResource(nulls).query({
        request: { sorting: [{ key: "rank", dir }], pagination: { pageSize: 100 } },
      });
      expect(response.rows.map((row) => row.id)).toEqual(expected(dir, nulls));
    });

    it.each(combinations)("walks %s with nulls %s across cursor pages", async (dir, nulls) => {
      const resource = sortedResource(nulls);
      const page = (cursor: string | null) =>
        resource.query({
          request: { sorting: [{ key: "rank", dir }], pagination: { cursor, pageSize: 2 } },
        });
      const seen: number[] = [];
      let cursor: string | null = null;
      for (let index = 0; index < 10; index += 1) {
        const response = await page(cursor);
        seen.push(...response.rows.map((row) => row.id));
        if (response.pageInfo.mode !== "cursor") throw new Error("expected cursor pages");
        cursor = response.pageInfo.nextCursor;
        if (!cursor) break;
      }
      expect(seen).toEqual(expected(dir, nulls));
    });

    it("leaves the Postgres default alone when nothing is configured", async () => {
      const resource = engine.defineResource("people", {
        query: { scope: (f) => f.is("tenant", "a") },
      });
      const response = await resource.query({
        request: { sorting: [{ key: "rank", dir: "asc" }], pagination: { pageSize: 100 } },
      });
      expect(response.rows.map((row) => row.id)).toEqual(expected("asc", "last"));
    });
  });

  describe("default views", () => {
    it("loads the default view for query and findById, and a named view overrides it", async () => {
      const admin = { role: "admin" };
      const listed = await guarded.query({
        request: { pagination: { pageSize: 100 } },
        context: admin,
      });
      expect(listed.rows.map((row) => row.id)).toEqual(tenantA.map((row) => row.id));
      expect(Object.keys(listed.rows[0]!).sort()).toEqual(["id", "name"]);

      const found = await guarded.findById({ id: 1, context: admin });
      expect(found).toEqual({
        id: 1,
        name: "Ada",
        rank: 3,
        pets: expect.arrayContaining([{ label: "Rex" }, { label: "Tom" }]),
      });

      const viaView = await guarded.query({ view: "detail", request: {}, context: admin });
      expect(viaView.rows[0]).toHaveProperty("pets");
    });
  });

  describe("query.access and view.queryable", () => {
    const asClient = { role: "client" };
    const byRank = { sorting: [{ key: "rank" as const, dir: "asc" as const }] };
    const notAllowed = 'Sorting field "rank" is not allowed for resource "people"';

    it("rejects a field outside the access view on every method", async () => {
      const calls: Array<() => Promise<unknown>> = [
        () => guarded.query({ request: byRank, context: asClient }),
        () => guarded.queryIds({ request: byRank, context: asClient }),
        async () => guarded.idsQuery({ request: byRank, context: asClient }),
        () => guarded.queryRows({ request: byRank, ids: [1], context: asClient }),
        () => guarded.explain({ request: byRank, context: asClient }),
        () => guarded.scan({ request: byRank, context: asClient }, async () => 0),
        () => guarded.scanIds({ request: byRank, context: asClient }, async () => 0),
      ];
      for (const call of calls) await expect(call()).rejects.toThrow(notAllowed);
      await expect(
        guarded.queryFacets({ facets: [{ key: "rank" }], context: asClient }),
      ).rejects.toThrow('Facet field "rank" is not allowed for resource "people"');
    });

    it("allows the access view's own fields and still applies the scope", async () => {
      const response = await guarded.queryIds({
        request: {
          sorting: [{ key: "name", dir: "desc" }],
          filters: (f) => f.isNot("name", "Ada"),
          pagination: { pageSize: 100 },
        },
        context: asClient,
      });
      expect(response.ids).toEqual(
        tenantA
          .filter((row) => row.name !== "Ada")
          .sort((left, right) => right.name.localeCompare(left.name))
          .map((row) => row.id),
      );
      const embedded = (search: string) =>
        db
          .select({ id: people.id })
          .from(people)
          .where(inArray(people.id, guarded.idsQuery({ request: { search }, context: asClient })))
          .then((found) => found.map((row) => row.id));
      expect(await embedded("ad")).toEqual([1]);
      // Ivy (tenant b) matches the search but stays out through the scope.
      expect(await embedded("iv")).toEqual([]);
      const facets = await guarded.queryFacets({ facets: [{ key: "name" }], context: asClient });
      expect(facets.facets[0]?.key).toBe("name");
    });

    it("lets the admin context sort on any field", async () => {
      const response = await guarded.queryIds({
        request: { ...byRank, pagination: { pageSize: 100 } },
        context: { role: "admin" },
      });
      expect(response.ids).toEqual(expected("asc", "last"));
    });
  });

  describe("scanIds", () => {
    async function collect(resource: { scanIds: any }) {
      const batches: Array<{ ids: number[]; totalRows?: number }> = [];
      await resource.scanIds(
        { request: { sorting: [{ key: "rank", dir: "desc" }] }, batchSize: 3, count: "exact" },
        async (pages: AsyncIterable<{ ids: number[]; totalRows?: number }>) => {
          for await (const page of pages) batches.push(page);
        },
      );
      return batches;
    }

    it("streams every scoped id in sort order on the Postgres path", async () => {
      const batches = await collect(sortedResource("last"));
      expect(batches.flatMap((batch) => batch.ids)).toEqual(expected("desc", "last"));
      expect(batches.every((batch) => batch.ids.length <= 3)).toBe(true);
      expect(batches[0]?.totalRows).toBe(tenantA.length);
    });

    it("pages through a custom ids strategy the same way", async () => {
      let calls = 0;
      const resource = engine.defineResource("people", {
        query: {
          sort: { nulls: { rank: "last" } },
          scope: (f) => f.is("tenant", "a"),
        },
        strategy: {
          ids: async ({ request, utils }) => {
            calls += 1;
            return utils.executeIdsQuery({ request });
          },
        },
      });
      const batches = await collect(resource);
      expect(batches.flatMap((batch) => batch.ids)).toEqual(expected("desc", "last"));
      expect(batches[0]?.totalRows).toBe(tenantA.length);
      expect(calls).toBeGreaterThanOrEqual(3);
    });

    it("stops when the signal aborts", async () => {
      const controller = new AbortController();
      await expect(
        sortedResource("last").scanIds(
          { batchSize: 2, signal: controller.signal },
          async (pages) => {
            for await (const _ of pages) controller.abort();
          },
        ),
      ).rejects.toThrow("This operation was aborted");
    });
  });
});
