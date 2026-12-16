import { randomUUID } from "node:crypto";
import { defineRelations, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { integer, pgSchema, text } from "drizzle-orm/pg-core";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, expectTypeOf, it } from "vite-plus/test";

import { createQueryEngine } from "../index.js";
import type { QueryPageInfo, QueryRequestInput } from "../index.js";

const connectionString = process.env.TEST_DATABASE_URL;
const namespace = pgSchema(`resource_guards_${randomUUID().replaceAll("-", "")}`);
const accounts = namespace.table("accounts", {
  id: integer().primaryKey(),
  name: text().notNull(),
});
const docs = namespace.table("docs", {
  id: integer().primaryKey(),
  org: text().notNull(),
  title: text().notNull(),
  accountId: integer(),
});
const labels = namespace.table("labels", {
  id: integer().primaryKey(),
  docId: integer().notNull(),
  label: text().notNull(),
});
// `code` is not unique, so joining it repeats a doc once per matching row.
const cats = namespace.table("cats", {
  id: integer().primaryKey(),
  code: text().notNull(),
  label: text().notNull(),
});
const schema = { accounts, docs, labels, cats };
const relations = defineRelations(schema, (r) => ({
  docs: {
    account: r.one.accounts({ from: r.docs.accountId, to: r.accounts.id }),
    labels: r.many.labels({ from: r.docs.id, to: r.labels.docId }),
    byCat: r.one.cats({ from: r.docs.org, to: r.cats.code }),
  },
}));
const client = new Pool({ connectionString, max: 12 });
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

const capped = engine.defineResource("docs", {
  relations: { account: true, labels: true },
  query: {
    pagination: { modes: ["offset", "cursor"], countCap: 10, maxCount: "exact" },
    facets: { allowed: ["org", "account.name"] },
    scope: (filters) => filters.is("org", "a"),
  },
});
const skipping = engine.defineResource("docs", {
  relations: { account: true },
  query: {
    pagination: { modes: ["offset"], countCap: 10, maxCount: "exact" },
    facets: { allowed: ["accountId", "account.name"], whenCapped: "skip" },
    scope: (filters) => filters.is("org", "a"),
  },
});
// Equality on a text column is compiled to lower(column) = $1, which PostgreSQL cannot estimate,
// so the estimated tests use an unscoped resource filtered on a numeric column.
const estimating = engine.defineResource("docs", {
  relations: { account: true },
  query: {
    pagination: { modes: ["offset"], countCap: 10 },
    facets: { allowed: ["accountId"], whenCapped: "skip" },
  },
});
const guarded = engine.defineResource("docs", {
  query: { pagination: { modes: ["offset"] }, validation: { maxPageIndex: 3 } },
});

function request(
  pagination: Partial<Extract<QueryRequestInput<any>["pagination"], { mode?: "offset" }>> = {},
  extra: Partial<QueryRequestInput<any>> = {},
): QueryRequestInput<any> {
  return {
    pagination: { mode: "offset", pageIndex: 1, pageSize: 10, count: "capped", ...pagination },
    filters: [],
    search: { value: "", fields: [] },
    sorting: [{ key: "id", dir: "asc" }],
    ...extra,
  };
}

/** Poll until `count` sessions wait on a lock; resolves with how many do when time runs out. */
async function waitForLockWaiters(count: number, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  let waiting = 0;
  while (Date.now() < deadline) {
    const [row] = await db.execute(
      sql`select count(*)::int as waiting from pg_stat_activity
          where wait_event_type = 'Lock' and datname = current_database()`,
      "objects",
    );
    waiting = Number((row as { waiting: number }).waiting);
    if (waiting >= count) return waiting;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return waiting;
}

/** Create pg_trgm once, even when another test file creates it at the same moment. */
async function ensureTrigramExtension() {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await db.execute(sql`create extension if not exists pg_trgm`);
      return;
    } catch (error) {
      const [row] = await db.execute(
        sql`select 1 as present from pg_extension where extname = 'pg_trgm'`,
        "objects",
      );
      if (row) return;
      if (attempt === 4) throw error;
    }
  }
}

/** Holds a lock that makes every statement on `docs` wait, so a timeout is deterministic. */
async function withBlockedDocs<T>(
  run: (release: () => Promise<void>) => Promise<T>,
  table = `"${namespace.schemaName}"."docs"`,
  holdMs = 600,
) {
  const locker = await client.connect();
  await locker.query("begin");
  await locker.query(`lock table ${table} in access exclusive mode`);
  let released = false;
  const release = async () => {
    if (released) return;
    released = true;
    // Let a statement reach the lock, then keep holding it well past every timeout in these
    // tests, so a slow machine cannot release the table before a timeout fires.
    await waitForLockWaiters(1, 5000);
    await new Promise((resolve) => setTimeout(resolve, holdMs));
    await locker.query("rollback");
    locker.release();
  };
  try {
    return await run(release);
  } finally {
    await release();
  }
}

describe.skipIf(!connectionString)("count modes and guards", () => {
  beforeAll(async () => {
    await db.execute(sql`create schema ${sql.identifier(namespace.schemaName)}`);
    await db.execute(sql`create table ${accounts} (id integer primary key, name text not null)`);
    await db.execute(sql`create table ${docs} (
      id integer primary key, org text not null, title text not null, "accountId" integer
    )`);
    await db.execute(sql`create table ${labels} (
      id integer primary key, "docId" integer not null, label text not null
    )`);
    await db.insert(accounts).values([
      { id: 1, name: "Odd" },
      { id: 2, name: "Even" },
    ]);
    // 25 rows in org "a" (ids 1..25) and 3 in org "b".
    await db.execute(sql`
      insert into ${docs} (id, org, title, "accountId")
      select n, case when n <= 25 then 'a' else 'b' end, 'doc ' || n, 1 + n % 2
      from generate_series(1, 28) as n
    `);
    await db.execute(
      sql`create table ${cats} (id integer primary key, code text not null, label text not null)`,
    );
    await db.insert(cats).values([
      { id: 1, code: "a", label: "x" },
      { id: 2, code: "a", label: "y" },
      { id: 3, code: "b", label: "x" },
    ]);
    await db.insert(labels).values([
      { id: 1, docId: 1, label: "red" },
      { id: 2, docId: 1, label: "red" },
      { id: 3, docId: 2, label: "red" },
    ]);
    await db.execute(sql`analyze ${docs}`);
    statements.length = 0;
  });

  afterAll(async () => {
    await db.execute(sql`drop schema if exists ${sql.identifier(namespace.schemaName)} cascade`);
    await client.end();
  });

  describe("capped count", () => {
    it("reports an exact count while the matches fit under the cap", async () => {
      const result = await capped.queryIds({
        request: request(
          {},
          {
            filters: [{ type: "condition", key: "id", operator: "isAnyOf", value: [1, 2, 3, 4] }],
          },
        ),
      });
      expect(result.pageInfo).toEqual({
        mode: "offset",
        pageIndex: 1,
        pageSize: 10,
        hasNextPage: false,
        count: "capped",
        rowCount: 4,
        exact: true,
      });
    });

    it("stops counting at the cap and says the count is not exact", async () => {
      const result = await capped.queryIds({ request: request() });
      expect(result.ids).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      expect(result.pageInfo).toEqual({
        mode: "offset",
        pageIndex: 1,
        pageSize: 10,
        hasNextPage: true,
        count: "capped",
        rowCount: 10,
        exact: false,
      });
    });

    it("counts one row past the cap in SQL, not the whole table", async () => {
      statements.length = 0;
      await capped.queryIds({ request: request() });
      const count = statements.find((query) => query.includes("capped_matching_ids"));
      expect(count).toBeDefined();
      expect(count).toContain("limit");
      expect(count).not.toContain("count(distinct");
    });

    it("reads hasNextPage from a lookahead row while the count is capped", async () => {
      const second = await capped.queryIds({ request: request({ pageIndex: 2 }) });
      expect(second.ids).toEqual([11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
      expect(second.pageInfo).toMatchObject({ hasNextPage: true, count: "capped", exact: false });
      const last = await capped.queryIds({ request: request({ pageIndex: 3 }) });
      expect(last.ids).toEqual([21, 22, 23, 24, 25]);
      expect(last.pageInfo).toMatchObject({ hasNextPage: false, count: "capped", exact: false });
    });

    it("returns an empty page without a second statement when nothing matches", async () => {
      const result = await capped.queryIds({
        request: request(
          {},
          {
            filters: [{ type: "condition", key: "title", operator: "is", value: "nothing" }],
          },
        ),
      });
      expect(result.ids).toEqual([]);
      expect(result.pageInfo).toMatchObject({
        count: "capped",
        rowCount: 0,
        exact: true,
        hasNextPage: false,
      });
    });

    it("counts distinct roots when a to-many relation repeats them", async () => {
      const result = await capped.queryIds({
        request: request(
          {},
          {
            filters: [{ type: "condition", key: "labels.label", operator: "is", value: "red" }],
          },
        ),
      });
      expect(result.ids).toEqual([1, 2]);
      expect(result.pageInfo).toMatchObject({ count: "capped", rowCount: 2, exact: true });
    });

    it("works with cursor pages", async () => {
      const first = await capped.queryIds({
        request: {
          ...request(),
          pagination: { mode: "cursor", cursor: null, pageSize: 10, count: "capped" },
        },
      });
      expect(first.pageInfo).toMatchObject({
        mode: "cursor",
        count: "capped",
        rowCount: 10,
        exact: false,
      });
      expect((first.pageInfo as { nextCursor: string | null }).nextCursor).not.toBeNull();
    });

    it("lets a resource default to a capped count", async () => {
      const defaulted = engine.defineResource("docs", {
        query: {
          pagination: { modes: ["offset"], countCap: 5 },
          defaults: { pagination: { mode: "offset", count: "capped" } },
        },
      });
      const result = await defaulted.queryIds({
        request: {
          pagination: { pageIndex: 1, pageSize: 2 },
          filters: [],
          search: { value: "", fields: [] },
          sorting: [],
        },
      });
      expect(result.pageInfo).toMatchObject({ count: "capped", rowCount: 5, exact: false });
    });

    it("uses a cap of 10,000 when the resource sets none", async () => {
      const plain = engine.defineResource("docs", { query: { pagination: { modes: ["offset"] } } });
      const result = await plain.queryIds({ request: request() });
      expect(result.pageInfo).toMatchObject({ count: "capped", rowCount: 28, exact: true });
    });

    it.each([0, -1, 1.5])("rejects a count cap of %s", (countCap) => {
      expect(() => engine.defineResource("docs", { query: { pagination: { countCap } } })).toThrow(
        "Count cap",
      );
    });
  });

  describe("capped count over a join that repeats roots", () => {
    const repeating = engine.defineResource("docs", {
      relations: { byCat: true },
      query: { pagination: { modes: ["offset"], countCap: 20 } },
    });
    const onLabel = {
      filters: [
        {
          type: "condition" as const,
          key: "byCat.label",
          operator: "isAnyOf" as const,
          value: ["x", "y"],
        },
      ],
    };

    it("counts each root once, as the exact count does", async () => {
      const exactRepeating = engine.defineResource("docs", {
        relations: { byCat: true },
        query: { pagination: { modes: ["offset"], countCap: 20, maxCount: "exact" } },
      });
      const exact = await exactRepeating.queryIds({
        request: request({ count: "exact" }, onLabel),
      });
      expect(exact.pageInfo).toMatchObject({ count: "exact", rowCount: 28 });
      const uncapped = engine.defineResource("docs", {
        relations: { byCat: true },
        query: { pagination: { modes: ["offset"], countCap: 100 } },
      });
      const result = await uncapped.queryIds({ request: request({ count: "capped" }, onLabel) });
      expect(result.pageInfo).toMatchObject({ count: "capped", rowCount: 28, exact: true });
    });

    it("stops at the cap through the distinct branch", async () => {
      statements.length = 0;
      const result = await repeating.queryIds({ request: request({ count: "capped" }, onLabel) });
      expect(result.pageInfo).toMatchObject({ count: "capped", rowCount: 20, exact: false });
      expect(
        statements.some(
          (query) => query.includes("capped_matching_ids") && query.includes("distinct"),
        ),
      ).toBe(true);
    });
  });

  describe("estimated count", () => {
    it("uses the planner estimate when it is above the cap", async () => {
      const result = await estimating.queryIds({ request: request({ count: "estimated" }) });
      expect(result.pageInfo).toMatchObject({ count: "estimated", hasNextPage: true });
      expect((result.pageInfo as { rowCount: number }).rowCount).toBe(28);
      expect(result.ids).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    });

    it("looks ahead for the next page because an estimate proves nothing", async () => {
      const result = await estimating.queryIds({
        request: request({ count: "estimated", pageIndex: 3 }),
      });
      expect(result.ids).toEqual([21, 22, 23, 24, 25, 26, 27, 28]);
      expect(result.pageInfo).toMatchObject({ count: "estimated", hasNextPage: false });
    });

    it("falls back to a capped count when a filter goes through a relation", async () => {
      const result = await capped.queryIds({
        request: request(
          { count: "estimated" },
          {
            filters: [{ type: "condition", key: "account.name", operator: "is", value: "Odd" }],
          },
        ),
      });
      expect(result.pageInfo).toMatchObject({ count: "capped", rowCount: 10, exact: false });
    });

    it("falls back to a capped count when the planner cannot estimate the filter", async () => {
      // lower(org) = $1 has no statistics, so the estimate is tiny whatever the data holds.
      const result = await capped.queryIds({ request: request({ count: "estimated" }) });
      expect(result.pageInfo).toMatchObject({ count: "capped", rowCount: 10, exact: false });
    });

    it("falls back to a capped count when the estimate is small", async () => {
      const result = await capped.queryIds({
        request: request(
          { count: "estimated" },
          {
            filters: [{ type: "condition", key: "id", operator: "is", value: 3 }],
          },
        ),
      });
      expect(result.pageInfo).toMatchObject({ count: "capped", rowCount: 1, exact: true });
    });
  });

  describe("maxCount: the resource decides the most a count costs", () => {
    const lowered = engine.defineResource("docs", {
      query: { pagination: { modes: ["offset"], countCap: 10 } },
    });

    it("lowers a client's exact count to capped by default", async () => {
      const result = await lowered.queryIds({ request: request({ count: "exact" }) });
      expect(result.pageInfo).toMatchObject({ count: "capped", rowCount: 10, exact: false });
    });

    it("keeps a cheaper count the client asked for", async () => {
      const result = await lowered.queryIds({ request: request({ count: "none" }) });
      expect(result.pageInfo).toMatchObject({ count: "none", rowCount: null });
    });

    it("lowers capped to estimated, and anything to none", async () => {
      const estimated = engine.defineResource("docs", {
        query: { pagination: { modes: ["offset"], countCap: 10, maxCount: "estimated" } },
      });
      const none = engine.defineResource("docs", {
        query: { pagination: { modes: ["offset"], countCap: 10, maxCount: "none" } },
      });
      const fromEstimated = await estimated.queryIds({ request: request({ count: "exact" }) });
      expect(["estimated", "capped"]).toContain(fromEstimated.pageInfo.count);
      const fromNone = await none.queryIds({ request: request({ count: "exact" }) });
      expect(fromNone.pageInfo).toMatchObject({ count: "none", rowCount: null });
    });

    it("counts an offset page with no count asked as capped", async () => {
      const { pagination: _ignored, ...rest } = request();
      const result = await lowered.queryIds({ request: rest as QueryRequestInput<any> });
      expect(result.pageInfo).toMatchObject({ count: "capped" });
    });

    it("never lowers the exact total of a scan", async () => {
      const total = await lowered.scan({ count: "exact", batchSize: 100 }, async (batches) => {
        for await (const batch of batches) return batch.totalRows;
        return undefined;
      });
      expect(total).toBeGreaterThan(10);
    });

    it("rejects a default count above maxCount, and an unknown maxCount", () => {
      expect(() =>
        engine.defineResource("docs", {
          query: { defaults: { pagination: { mode: "offset", count: "exact" } } },
        }),
      ).toThrow('above its pagination.maxCount "capped"');
      expect(() =>
        engine.defineResource("docs", {
          query: { pagination: { maxCount: "all" as never } },
        }),
      ).toThrow("maxCount");
    });
  });

  describe("exact and none keep their behavior", () => {
    it("still returns exact counts", async () => {
      const result = await capped.queryIds({ request: request({ count: "exact" }) });
      expect(result.pageInfo).toMatchObject({ count: "exact", rowCount: 25, hasNextPage: true });
    });

    it("still looks ahead without a count", async () => {
      const result = await capped.queryIds({ request: request({ count: "none" }) });
      expect(result.pageInfo).toMatchObject({ count: "none", rowCount: null, hasNextPage: true });
    });
  });

  describe("facets when the count is capped", () => {
    const facets = [{ key: "accountId" as const }];

    it("skips facets once the cap is hit and says so", async () => {
      statements.length = 0;
      const result = await skipping.query({ request: request({}, { facets }) });
      expect(result.pageInfo).toMatchObject({ count: "capped", exact: false });
      expect(result.facets).toEqual([
        { key: "accountId", status: "skipped", reason: "above-cap", options: [] },
      ]);
      expect(statements.some((query) => query.includes("group by"))).toBe(false);
    });

    it("still computes facets when the matches fit under the cap", async () => {
      const result = await skipping.query({
        request: request(
          {},
          {
            facets,
            filters: [{ type: "condition", key: "id", operator: "isAnyOf", value: [1, 2, 3] }],
          },
        ),
      });
      expect(result.pageInfo).toMatchObject({ count: "capped", rowCount: 3, exact: true });
      expect(result.facets).toEqual([
        {
          key: "accountId",
          status: "ok",
          options: [
            { value: 2, count: 2 },
            { value: 1, count: 1 },
          ],
          nextCursor: undefined,
          total: 2,
        },
      ]);
    });

    it("skips facets above an estimated count too", async () => {
      const result = await estimating.query({
        request: request({ count: "estimated" }, { facets }),
      });
      expect(result.pageInfo).toMatchObject({ count: "estimated" });
      expect(result.facets?.[0]).toMatchObject({ status: "skipped", reason: "above-cap" });
    });

    it("never skips facets for an exact count", async () => {
      const result = await skipping.query({ request: request({ count: "exact" }, { facets }) });
      expect(result.facets?.[0]).toMatchObject({ status: "ok" });
    });

    it("runs facets by default even when the cap is hit", async () => {
      const result = await capped.query({
        request: request({}, { facets: [{ key: "account.name" }] }),
      });
      expect(result.pageInfo).toMatchObject({ count: "capped", exact: false });
      expect(result.facets?.[0]).toMatchObject({ status: "ok" });
      expect(result.facets?.[0]?.options).toEqual([
        { value: "Even", count: 13 },
        { value: "Odd", count: 12 },
      ]);
    });

    it("marks facets resolved by queryFacets as ok", async () => {
      const result = await capped.queryFacets({ request: request(), facets: [{ key: "org" }] });
      expect(result.facets[0]).toMatchObject({ key: "org", status: "ok" });
    });

    it.each(["sometimes", 1])("rejects whenCapped %s", (whenCapped) => {
      expect(() =>
        engine.defineResource("docs", { query: { facets: { whenCapped: whenCapped as never } } }),
      ).toThrow("whenCapped");
    });
  });

  describe("maxPageIndex", () => {
    it("accepts the last allowed page and rejects the next one", async () => {
      await expect(
        guarded.queryIds({ request: request({ pageIndex: 3, count: "none" }) }),
      ).resolves.toMatchObject({ ids: [21, 22, 23, 24, 25, 26, 27, 28] });
      await expect(
        guarded.queryIds({ request: request({ pageIndex: 4, count: "none" }) }),
      ).rejects.toThrow("Page index cannot exceed 3");
    });

    it("does not limit cursor pages", async () => {
      const both = engine.defineResource("docs", {
        query: {
          pagination: { modes: ["offset", "cursor"] },
          validation: { maxPageIndex: 1 },
        },
      });
      await expect(
        both.queryIds({
          request: {
            ...request(),
            pagination: { mode: "cursor", cursor: null, pageSize: 5, count: "none" },
          },
        }),
      ).resolves.toMatchObject({ ids: [1, 2, 3, 4, 5] });
    });

    it("is unlimited by default", async () => {
      await expect(
        capped.queryIds({ request: request({ pageIndex: 5000, count: "none" }) }),
      ).resolves.toMatchObject({ ids: [] });
    });

    it("is also enforced for trusted executions and facets", async () => {
      await expect(
        guarded.query({ request: request({ pageIndex: 9, count: "none" }) }),
      ).rejects.toThrow("Page index cannot exceed 3");
    });
  });

  describe("search plan chosen by a probe", () => {
    const plansNamespace = pgSchema(`resource_plan_${randomUUID().replaceAll("-", "")}`);
    const owners = plansNamespace.table("owners", {
      id: integer().primaryKey(),
      name: text().notNull(),
    });
    const notes = plansNamespace.table("notes", {
      id: integer().primaryKey(),
      body: text().notNull(),
      ownerId: integer().notNull(),
    });
    // `ownerId` is not unique here: a filter through `alias` repeats a note once per alias.
    const aliases = plansNamespace.table("aliases", {
      id: integer().primaryKey(),
      ownerId: integer().notNull(),
      alias: text().notNull(),
    });
    const planSchema = { owners, notes, aliases };
    const planRelations = defineRelations(planSchema, (r) => ({
      notes: {
        owner: r.one.owners({ from: r.notes.ownerId, to: r.owners.id }),
        alias: r.one.aliases({ from: r.notes.ownerId, to: r.aliases.ownerId }),
      },
    }));
    const planStatements: string[] = [];
    const planParams: unknown[][] = [];
    // What the engine ran on `notes`, in order: `C:` a count, `P:` the page, then `U` for the
    // indexed plan (a union of trigram branches) or `O` for the ordinary plan.
    const events: string[] = [];
    const planDb = drizzle({
      client,
      relations: planRelations,
      logger: {
        logQuery(query, params) {
          planStatements.push(query);
          planParams.push(params);
          if (query.includes('"notes"') && !query.startsWith("explain")) {
            if (query.includes("count(*)"))
              events.push(`C:${query.includes(" union ") ? "U" : "O"}`);
            else if (query.includes('"notes"."id"'))
              events.push(`P:${query.includes(" union ") ? "U" : "O"}`);
          }
        },
      },
    });
    const planEngine = createQueryEngine({
      db: planDb,
      schema: planSchema,
      relations: planRelations,
    });
    const search = planEngine.defineResource("notes", {
      relations: { owner: true, alias: true },
      query: {
        search: { allowed: ["body", "owner.name"] },
        pagination: { maxCount: "exact" },
      },
    });
    const blockedNotes = () => `"${plansNamespace.schemaName}"."notes"`;

    beforeAll(async () => {
      await ensureTrigramExtension();
      await db.execute(sql`create schema ${sql.identifier(plansNamespace.schemaName)}`);
      await db.execute(sql`create table ${owners} (id integer primary key, name text not null)`);
      await db.execute(sql`create table ${notes} (
        id integer primary key, body text not null, "ownerId" integer not null
      )`);
      await db.execute(sql`create table ${aliases} (
        id integer primary key, "ownerId" integer not null, alias text not null
      )`);
      await db.execute(sql`create index on ${notes} using gin (lower(body) gin_trgm_ops)`);
      await db.execute(sql`create index on ${owners} using gin (lower(name) gin_trgm_ops)`);
      await db.execute(
        sql`insert into ${owners} select n, 'owner ' || n from generate_series(1, 12100) as n`,
      );
      // 12,100 notes: every body holds "common"; three also hold "zebra".
      await db.execute(sql`
        insert into ${notes}
        select n, 'common note ' || n || case when n in (5, 600, 12000) then ' zebra' else '' end, n
        from generate_series(1, 12100) as n
      `);
      // 4,000 aliases for each zebra note's owner: 12,000 copies, past the probe's 10,001.
      await db.execute(sql`
        insert into ${aliases}
        select n, (array[5, 600, 12000])[(n % 3) + 1], 'alias ' || n
        from generate_series(1, 12000) as n
      `);
      await db.execute(sql`analyze ${notes}`);
      await db.execute(sql`analyze ${owners}`);
      await db.execute(sql`analyze ${aliases}`);
    });

    afterAll(async () => {
      await db.execute(
        sql`drop schema if exists ${sql.identifier(plansNamespace.schemaName)} cascade`,
      );
    });

    function searching(
      value: string,
      count: "none" | "capped" | "estimated" | "exact",
      filters: QueryRequestInput<any>["filters"] = [],
    ): QueryRequestInput<any> {
      return {
        pagination: { mode: "offset" as const, pageIndex: 1, pageSize: 5, count },
        filters,
        search: { value, fields: ["body", "owner.name"] },
        sorting: [{ key: "id", dir: "asc" as const }],
      };
    }

    it.each([
      ["common", "none", ["C:U", "P:O"], { count: "none", hasNextPage: true }],
      ["zebra", "none", ["C:U", "P:U"], { count: "none", hasNextPage: false }],
      ["common", "capped", ["C:U", "P:O"], { count: "capped", rowCount: 10_000, exact: false }],
      ["zebra", "capped", ["C:U", "P:U"], { count: "capped", rowCount: 3, exact: true }],
      ["common", "estimated", ["C:U", "P:O"], { count: "capped", rowCount: 10_000, exact: false }],
      ["zebra", "exact", ["C:U", "P:U"], { count: "exact", rowCount: 3 }],
      ["common", "exact", ["C:U", "C:O", "P:O"], { count: "exact", rowCount: 12_100 }],
    ] as const)("searches %s with a %s count: %j", async (term, count, expected, pageInfo) => {
      events.length = 0;
      planStatements.length = 0;
      const result = await search.queryIds({ request: searching(term, count) });
      expect(result.ids).toEqual(term === "zebra" ? [5, 600, 12000] : [1, 2, 3, 4, 5]);
      expect(result.pageInfo).toMatchObject(pageInfo);
      expect(events).toEqual(expected);
      // No time budget, no statement_timeout, no planner-cost comparison.
      expect(planStatements.some((query) => query.includes("statement_timeout"))).toBe(false);
      expect(planStatements.some((query) => query.startsWith("explain"))).toBe(false);
    });

    it("takes the same plan on a busy server", async () => {
      events.length = 0;
      const result = (await withBlockedDocs(
        async (release) => {
          const pending = search.queryIds({ request: searching("zebra", "capped") });
          await new Promise((resolve) => setTimeout(resolve, 400));
          await release();
          return pending;
        },
        blockedNotes(),
        600,
      )) as Awaited<ReturnType<typeof search.queryIds>>;
      expect(result.ids).toEqual([5, 600, 12000]);
      expect(events).toEqual(["C:U", "P:U"]);
    });

    it("takes the same plan in a caller's transaction", async () => {
      events.length = 0;
      await planDb.transaction(async (tx) => {
        const result = await search.queryIds({
          db: tx as never,
          request: searching("zebra", "capped"),
        });
        expect(result.ids).toEqual([5, 600, 12000]);
      });
      expect(events).toEqual(["C:U", "P:U"]);
    });

    it("counts each root once when a filter through a relation repeats it", async () => {
      // Every zebra note joins 4,000 aliases: 12,000 rows for 3 notes. A branch that kept copies
      // would fill the probe's 10,001 rows with them and lose a note.
      events.length = 0;
      const filters: QueryRequestInput<any>["filters"] = [
        { type: "condition", key: "alias.alias", operator: "isNotEmpty", value: null },
      ];
      const result = await search.queryIds({ request: searching("zebra", "exact", filters) });
      expect(result.pageInfo).toMatchObject({ count: "exact", rowCount: 3 });
      expect(result.ids).toEqual([5, 600, 12000]);
      expect(events[0]).toBe("C:U");
    });

    it("skips the page when the probe finds nothing, with or without a count", async () => {
      for (const count of ["none", "capped"] as const) {
        events.length = 0;
        const result = await search.queryIds({ request: searching("nothing-here", count) });
        expect(result.ids).toEqual([]);
        expect(result.pageInfo).toMatchObject({ hasNextPage: false });
        expect(events).toEqual(["C:U"]);
      }
    });

    it("probes 10,001 rows, or the cap plus one for a capped count with a larger cap", async () => {
      const wideCap = planEngine.defineResource("notes", {
        relations: { owner: true },
        query: {
          search: { allowed: ["body", "owner.name"] },
          pagination: { countCap: 20_000, maxCount: "exact" },
        },
      });
      const probeLimit = () => {
        const at = planStatements.findIndex(
          (query) => query.includes("count(*)") && query.includes(" union "),
        );
        return planParams[at]!.at(-1);
      };
      for (const [count, limit] of [
        ["none", 10_001],
        ["exact", 10_001],
        ["capped", 20_001],
      ] as const) {
        planStatements.length = 0;
        planParams.length = 0;
        const result = await wideCap.queryIds({ request: searching("common", count) });
        expect(probeLimit()).toBe(limit);
        if (count === "capped") continue;
        expect(result.ids).toEqual([1, 2, 3, 4, 5]);
      }
      // 12,100 matches fit under a cap of 20,000: the capped count is exact.
      const underCap = await wideCap.queryIds({ request: searching("common", "capped") });
      expect(underCap.pageInfo).toMatchObject({ count: "capped", rowCount: 12_100, exact: true });
    });

    it("runs the probe once when the count and the page both need it", async () => {
      events.length = 0;
      await search.query({ request: searching("zebra", "capped") });
      expect(events.filter((event) => event === "C:U")).toHaveLength(1);
    });
  });

  it("types pageInfo so count narrows rowCount", () => {
    const info = { count: "none", rowCount: null } as QueryPageInfo;
    expect(info.rowCount).toBeNull();
    if (info.count === "none") expectTypeOf(info.rowCount).toEqualTypeOf<null>();
    if (info.count === "exact") expectTypeOf(info.rowCount).toEqualTypeOf<number>();
    if (info.count === "capped") expectTypeOf(info.exact).toEqualTypeOf<boolean>();
    if (info.count === "estimated") expectTypeOf(info.rowCount).toEqualTypeOf<number>();
  });
});
