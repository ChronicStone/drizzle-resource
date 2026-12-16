import { randomUUID } from "node:crypto";
import { defineRelations, sql } from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { boolean, integer, pgSchema, text, uuid } from "drizzle-orm/pg-core";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { createQueryEngine } from "../index.js";
import type { QueryEvent, QueryFacetRequest, QueryRequestInput } from "../index.js";

const connectionString = process.env.TEST_DATABASE_URL;
const namespace = pgSchema(`resource_speed_${randomUUID().replaceAll("-", "")}`);
const status = namespace.enum("record_status", ["draft", "published", "archived"]);
const owners = namespace.table("owners", {
  id: uuid().primaryKey(),
  name: text().notNull(),
  region: text().notNull(),
});
const records = namespace.table("records", {
  id: uuid().primaryKey(),
  code: integer().notNull(),
  active: boolean().notNull(),
  status: status().notNull(),
  name: text().notNull(),
  kind: text().notNull(),
  tier: text().notNull(),
  ownerId: uuid("owner_id").notNull(),
});
const documents = namespace.table("documents", {
  id: text().primaryKey(),
  title: text().notNull(),
});
const schema = { owners, records, documents };
const relations = defineRelations(schema, (r) => ({
  records: { owner: r.one.owners({ from: r.records.ownerId, to: r.owners.id }) },
}));

const rows = 40_000;
const client = new Pool({ connectionString, max: 8 });
const statements: Array<{ sql: string; params: unknown[] }> = [];
const events: QueryEvent[] = [];
const db = drizzle({
  client,
  relations,
  logger: { logQuery: (query, params) => void statements.push({ sql: query, params }) },
});
const engine = createQueryEngine({
  db,
  schema,
  relations,
  onQuery: (event) => void events.push(event),
});
const searchable = ["id", "code", "active", "status", "name", "owner.name", "owner.id"] as const;
const facetable = ["kind", "tier", "active", "status", "code", "owner.name", "owner.region"];
function define(
  options: {
    splitAbove?: number;
    whenCapped?: "skip" | "run";
    scope?: boolean;
    summary?: boolean;
  } = {},
) {
  return engine.defineResource("records", {
    relations: { owner: true },
    query: {
      pagination: { maxCount: "exact", modes: ["offset"] },
      search: { allowed: [...searchable] },
      facets: {
        allowed: facetable as never,
        splitAbove: options.splitAbove ?? Infinity,
        whenCapped: options.whenCapped ?? "run",
      },
      ...(options.scope ? { scope: (filters: any) => filters.is("active", true) } : {}),
    },
    ...(options.summary
      ? {
          summary: (t: typeof records) => ({
            total: sql<number>`coalesce(sum(${t.code}), 0)`.mapWith(Number),
          }),
        }
      : {}),
  } as never) as any;
}
const grouped = define();
const split = define({ splitAbove: 10_000 });
const scopedSplit = define({ splitAbove: 10_000, scope: true });
const scopedSplitLow = define({ splitAbove: 5_000, scope: true });
const scopedGrouped = define({ scope: true });
const skipping = define({ whenCapped: "skip" });
const summarized = define({ summary: true });
const documentsResource = engine.defineResource("documents", {
  query: { pagination: { maxCount: "exact" } },
});

function request(
  extra: Partial<QueryRequestInput<any>> = {},
  count = "exact",
): QueryRequestInput<any> {
  return {
    pagination: { mode: "offset", pageIndex: 1, pageSize: 10, count } as never,
    filters: [],
    search: { value: "", fields: [] },
    sorting: [{ key: "id", dir: "asc" }],
    ...extra,
  };
}
const stagesRun = (stage: string) => events.filter((event) => event.stage === stage);
async function scalar(query: SQL) {
  const [row] = await db.execute<{ value: unknown }>(query, "objects");
  return Number(row?.value);
}
/** `lower(column::text) like '%term%'` over the given columns: what a search means. */
function likeAny(term: string, columns: SQLWrapper[]) {
  const pattern = `%${term.toLowerCase()}%`;
  return sql.join(
    columns.map((column) => sql`lower(${column}::text) like ${pattern}`),
    sql` or `,
  );
}

describe.skipIf(!connectionString)("speed optimizations on PostgreSQL", () => {
  beforeAll(async () => {
    const name = sql.identifier(namespace.schemaName);
    await db.execute(sql`create extension if not exists pg_trgm`).catch(() => undefined);
    await db.execute(sql`create schema ${name}`);
    await db.execute(
      sql`create type ${name}.record_status as enum ('draft', 'published', 'archived')`,
    );
    await db.execute(
      sql`create table ${owners} (id uuid primary key, name text not null, region text not null)`,
    );
    await db.execute(sql`create table ${records} (
      id uuid primary key, code integer not null, active boolean not null,
      status ${name}.record_status not null, name text not null, kind text not null,
      tier text not null, owner_id uuid not null
    )`);
    await db.execute(sql`create table ${documents} (id text primary key, title text not null)`);
    await db.execute(sql`
      insert into ${owners}
      select md5('owner' || n)::uuid, 'owner ' || n || case when n = 7 then ' quokka' else '' end,
        (array['eu', 'us'])[1 + n % 2]
      from generate_series(1, 200) n
    `);
    await db.execute(sql`
      insert into ${records}
      select md5('record' || n)::uuid, n - 20000, n % 3 = 0,
        ((array['draft', 'published', 'archived'])[1 + n % 3])::${name}.record_status,
        'record ' || n || case when n % 5000 = 17 then ' zebra' else '' end,
        (array['a', 'b', 'c', 'd'])[1 + n % 4], (array['gold', 'silver', 'bronze'])[1 + n % 7 % 3],
        md5('owner' || (1 + n % 200))::uuid
      from generate_series(1, ${rows}::int) n
    `);
    await db.execute(
      sql`insert into ${documents} values ('Doc-ABC', 'upper'), ('doc-abc', 'lower'), ('DOC-abc', 'mixed')`,
    );
    await db.execute(sql`create index on ${records} using gin (lower(name) gin_trgm_ops)`);
    await db.execute(sql`create index on ${owners} using gin (lower(name) gin_trgm_ops)`);
    await db.execute(sql`create index on ${records} (owner_id)`);
    await db.execute(sql`analyze ${owners}`);
    await db.execute(sql`analyze ${records}`);
    await db.execute(sql`analyze ${documents}`);
  }, 120_000);

  afterAll(async () => {
    await db.execute(sql`drop schema if exists ${sql.identifier(namespace.schemaName)} cascade`);
    await client.end();
  });

  beforeEach(() => {
    events.length = 0;
  });

  describe("search pruned by column type", () => {
    const columns = [records.id, records.code, records.active, records.status, records.name];
    const fields = ["id", "code", "active", "status", "name"];
    const sample = "0f8fad5b-d9cb-469f-a165-70867728950e";

    it("counts what lower(column::text) like '%term%' counts, for every kind of term", async () => {
      const [first] = await db.execute<{ id: string }>(
        sql`select id::text as id from ${records} order by code limit 1`,
        "objects",
      );
      const terms = [
        "zzz",
        "1",
        "-",
        "-1999",
        "1-2",
        "tru",
        "e",
        "fals",
        "arch",
        "d",
        first!.id,
        first!.id.toUpperCase(),
        first!.id.slice(4, 14),
        `${first!.id}0`,
        sample,
        "a_c",
        "%",
        "alice_smith@example.com",
        "t_ue",
        "1_2",
        "a_ch",
        "f%e",
        "100%",
        "\\",
        "zebra",
      ];
      for (const term of terms) {
        const expected = await scalar(
          sql`select count(*) as value from ${records} where ${likeAny(term, columns)}`,
        );
        const result = await grouped.query({
          request: request({ search: { value: term, fields } }),
        });
        expect([term, result.pageInfo.rowCount]).toEqual([term, expected]);
      }
    });

    it("answers a search no column can hold without running a count, a page or a facet", async () => {
      const result = await grouped.query({
        request: request({
          search: { value: "zzz", fields: ["id", "code", "active", "status"] },
          facets: [{ key: "kind" }, { key: "owner.name", missing: true, limit: 2 }],
        }),
      });
      expect(result.rows).toEqual([]);
      expect(result.pageInfo).toMatchObject({ count: "exact", rowCount: 0, hasNextPage: false });
      expect(result.facets).toEqual([
        { key: "kind", status: "ok", options: [], total: 0 },
        { key: "owner.name", status: "ok", options: [], nextCursor: null, total: 0, missing: 0 },
      ]);
      expect(events.filter((event) => event.stage !== "plan")).toEqual([]);
    });

    it("finds a whole UUID through the primary key", async () => {
      const [first] = await db.execute<{ id: string }>(
        sql`select id::text as id from ${records} where code = 5 limit 1`,
        "objects",
      );
      const result = await grouped.query({
        request: request({ search: { value: first!.id.toUpperCase(), fields: ["id", "name"] } }),
      });
      expect(result.rows.map((row: { code: number }) => row.code)).toEqual([5]);
      const page = stagesRun("ids")[0]!.sql;
      expect(page).toMatch(/"records"\."id" = \$\d/);
      expect(page).not.toContain('cast("records"."id" as text)');
    });

    it("keeps the trigram plan of a cross-table search with a UUID field", async () => {
      const search = { value: "zebra", fields: ["name", "owner.name", "id", "code"] };
      const result = await grouped.query({ request: request({ search }) });
      const expected = await scalar(
        sql`select count(*) as value from ${records} r join ${owners} o on o.id = r.owner_id
          where lower(r.name) like '%zebra%' or lower(o.name) like '%zebra%'`,
      );
      expect(result.pageInfo.rowCount).toBe(expected);
      // The probe chose the plan: the id and code fields cannot hold "zebra", so they have no branch.
      const probe = stagesRun("count")[0]!.sql;
      expect(probe).toContain(" union ");
      expect(probe).toContain('"probe_matching_ids"');
      expect(probe).not.toContain('"records"."id" as text');
      expect(probe).not.toContain('"records"."code" as text');
    });

    it("gives a whole UUID its own index branch in the cross-table union", async () => {
      const [owner] = await db.execute<{ id: string }>(
        sql`select id::text as id from ${owners} where name like '% quokka'`,
        "objects",
      );
      const search = { value: owner!.id, fields: ["name", "owner.name", "owner.id"] };
      const result = await grouped.query({ request: request({ search }) });
      const expected = await scalar(
        sql`select count(*) as value from ${records} where owner_id = ${owner!.id}::uuid`,
      );
      expect(result.pageInfo.rowCount).toBe(expected);
      const probe = stagesRun("count")[0]!.sql;
      expect(probe).toContain(" union ");
      expect(probe).toMatch(/"owners"\."id" = \$\d/);
    });
  });

  describe("findById on a text primary key", () => {
    it("compares the ID as stored, through the primary key, and reads one row", async () => {
      const start = statements.length;
      expect(await documentsResource.findById({ id: "Doc-ABC" })).toMatchObject({
        title: "upper",
      });
      expect(await documentsResource.findById({ id: "doc-abc" })).toMatchObject({
        title: "lower",
      });
      expect(await documentsResource.findById({ id: "DOC-ABC" })).toBeNull();
      const pages = statements
        .slice(start)
        .filter((statement) => /^select "id" from "[^"]+"\."documents"/.test(statement.sql));
      expect(pages).toHaveLength(3);
      for (const page of pages) {
        expect(page.sql).toMatch(/where "[^"]+"\."documents"\."id" = \$1/);
        expect(page.sql).not.toContain("lower(");
        // A unique key bounds the result to one row: no look-ahead row.
        expect(page.sql).toMatch(/limit \$2$/);
        expect(page.params).toEqual([expect.any(String), 1]);
      }
      // The page statement itself can use the primary key (a 3-row table would not bother).
      const connection = await client.connect();
      try {
        await connection.query("set enable_seqscan = off");
        const { rows: plan } = await connection.query(
          `explain (format json) ${pages[0]!.sql}`,
          pages[0]!.params,
        );
        expect(JSON.stringify(plan)).toContain("documents_pkey");
      } finally {
        await connection.query("reset all");
        connection.release();
      }
    });
  });

  describe("facets that cannot match", () => {
    const empty = [{ type: "condition", key: "code", operator: "gt", value: 1_000_000 }] as const;
    const facets: QueryFacetRequest<any>[] = [
      { key: "kind" },
      { key: "tier", mode: "include-self", missing: true },
      // `code` is the filtered key: without its own filter this facet still has buckets.
      { key: "code", limit: 3 },
    ];

    it("skips the facets that keep the filters once the count is 0", async () => {
      const result = await skipping.query({
        request: request({ filters: [...empty], facets }, "capped"),
      });
      expect(result.pageInfo).toMatchObject({ rowCount: 0 });
      expect(result.facets![0]).toEqual({ key: "kind", status: "ok", options: [], total: 0 });
      expect(result.facets![1]).toEqual({
        key: "tier",
        status: "ok",
        options: [],
        total: 0,
        missing: 0,
      });
      expect(result.facets![2]!.options).toHaveLength(3);
      expect(result.facets![2]!.total).toBe(rows);
      const facetStatements = stagesRun("facets");
      expect(facetStatements).toHaveLength(1);
      expect(facetStatements[0]!.shape).toContain("code:exclude-self");
    });

    it("skips them after a summary that counted 0", async () => {
      const result = await summarized.query({
        request: request({ filters: [...empty], facets }),
        summary: true,
      });
      expect(result.summary).toEqual({ total: 0 });
      expect(result.facets!.map((facet: { total: number }) => facet.total)).toEqual([0, 0, rows]);
      expect(stagesRun("facets")).toHaveLength(1);
    });
  });

  describe("a steered search", () => {
    const search = { value: "zebra", fields: ["name", "owner.name"] };
    const matching = sql`(lower(${records.name}) like '%zebra%' or exists (
      select 1 from ${owners} where ${owners.id} = ${records.ownerId} and lower(${owners.name}) like '%zebra%'))`;

    it("aggregates its few matches through the trigram indexes, in the facets and the summary", async () => {
      const result = await summarized.query({
        request: request({
          search,
          facets: [{ key: "kind" }, { key: "owner.region" }, { key: "tier", missing: true }],
        }),
        summary: true,
      });
      const expected = await db.execute<{ kind: string; count: number }>(
        sql`select kind, count(*)::int as count from ${records} where ${matching} group by kind order by 2 desc, 1`,
        "objects",
      );
      expect(result.facets![0]!.options).toEqual(
        expected.map((row) => ({ value: row.kind, count: row.count })),
      );
      expect(result.summary.total).toBe(
        await scalar(sql`select coalesce(sum(code), 0) as value from ${records} where ${matching}`),
      );
      expect(result.pageInfo.rowCount).toBe(
        await scalar(sql`select count(*) as value from ${records} where ${matching}`),
      );
      // One probe, then every aggregate on the indexed plan.
      expect(stagesRun("count")).toHaveLength(1);
      for (const event of [...stagesRun("facets"), ...stagesRun("summary")]) {
        expect(event.sql).toContain(" union ");
      }
    });

    it("keeps an exclude-self facet whose filter it drops on the ordinary plan", async () => {
      const result = await grouped.query({
        request: request({
          search,
          filters: [{ type: "condition", key: "kind", operator: "is", value: "b" }],
          facets: [{ key: "kind" }, { key: "tier" }],
        }),
      });
      const kinds = await db.execute<{ kind: string; count: number }>(
        sql`select kind, count(*)::int as count from ${records} where ${matching} group by kind order by 2 desc, 1`,
        "objects",
      );
      expect(result.facets![0]!.options).toEqual(
        kinds.map((row) => ({ value: row.kind, count: row.count })),
      );
      const facetStatements = stagesRun("facets");
      expect(facetStatements.find((event) => event.shape.includes("kind"))).toBeDefined();
      expect(facetStatements.filter((event) => event.sql.includes(" union "))).toHaveLength(1);
    });
  });

  describe("facets weighted by their foreign key", () => {
    it("weights a relation facet under root filters and a scope, without a known count", async () => {
      // The scope keeps 13,333 rows, the filter 11,667 of them: above the split threshold.
      const filters = [{ type: "condition", key: "code", operator: "lt", value: 15_000 }] as const;
      const facets: QueryFacetRequest<any>[] = [
        { key: "owner.region" },
        { key: "owner.name", limit: 5 },
      ];
      const result = await scopedSplitLow.query({
        request: request({ filters: [...filters], facets }),
      });
      const expected = await db.execute<{ region: string; count: number }>(
        sql`select o.region, count(*)::int as count from ${records} r join ${owners} o on o.id = r.owner_id
          where r.active and r.code < 15000 group by 1 order by 2 desc, 1`,
        "objects",
      );
      expect(result.facets![0]!.options).toEqual(
        expected.map((row) => ({ value: row.region, count: row.count })),
      );
      // Both facets share one statement over one weights scan, with the filters inside it.
      const weighted = stagesRun("facets").filter((event) => event.sql.includes("facet_weights"));
      expect(weighted).toHaveLength(1);
      expect(weighted[0]!.sql).toContain("grouping sets");
      expect(weighted[0]!.sql).toMatch(/from "[^"]+"\."records" where/);
      expect(result.facets).toEqual(
        (await scopedGrouped.query({ request: request({ filters: [...filters], facets }) })).facets,
      );
    });
  });

  describe("low-cardinality root facets after a split", () => {
    const facets: QueryFacetRequest<any>[] = [
      { key: "kind" },
      { key: "tier", limit: 2 },
      { key: "active", missing: true },
      { key: "status", limit: 1, cursor: "1" },
    ];

    it("reads the table once for all of them, with the results of the shared statement", async () => {
      const reference = await grouped.query({ request: request({ facets }) });
      events.length = 0;
      const result = await split.query({ request: request({ facets }) });
      expect(result.facets).toEqual(reference.facets);
      expect(result.facets![1]).toMatchObject({ nextCursor: "2", total: 3 });
      const facetEvents = events.filter((event) => event.stage === "facets");
      const single = facetEvents.filter((event) => event.sql.includes('"facet_base"'));
      expect(single).toHaveLength(1);
      expect(facetEvents.some((event) => event.sql.includes("grouping sets"))).toBe(false);
    });

    it("keeps the same buckets under filters and a scope", async () => {
      const filters = [{ type: "condition", key: "code", operator: "lt", value: 5_000 }] as const;
      const result = await scopedSplit.query({
        request: request({ filters: [...filters], facets }),
      });
      expect(result.facets).toEqual(
        (await scopedGrouped.query({ request: request({ filters: [...filters], facets }) })).facets,
      );
    });

    it("groups with a parallel hash aggregate in a single scan", async () => {
      const start = statements.length;
      await split.query({ request: request({ facets }) });
      const statement = statements
        .slice(start)
        .find((entry) => entry.sql.includes('"facet_base"'))!;
      const connection = await client.connect();
      try {
        // Make parallel workers worth it on a small test table, as they are on a big one.
        await connection.query(
          "set parallel_setup_cost = 0; set parallel_tuple_cost = 0; set min_parallel_table_scan_size = 0",
        );
        const { rows: explained } = await connection.query(
          `explain (format json) ${statement.sql}`,
          statement.params,
        );
        const plan = JSON.stringify(explained[0]["QUERY PLAN"]);
        expect(plan).toContain('"Partial Mode":"Partial"');
        expect(plan).toContain('"Strategy":"Hashed"');
        expect(plan).toContain('"Node Type":"Gather');
        expect(plan.match(/"Relation Name":"records"/g)).toHaveLength(1);
      } finally {
        await connection.query("reset all");
        connection.release();
      }
    });
  });

  describe("catalog reads", () => {
    it("reads the trigram indexes once for the engine's database and its transactions", async () => {
      const search = { value: "zebra", fields: ["name", "owner.name"] };
      const catalog = () =>
        statements.filter((statement) => statement.sql.includes("pg_catalog.pg_index")).length;
      await grouped.query({ request: request({ search }) });
      const before = catalog();
      for (let round = 0; round < 2; round++) {
        await db.transaction(async (tx) => {
          await grouped.query({ db: tx, request: request({ search }) });
        });
      }
      expect(catalog()).toBe(before);
    });
  });
});
