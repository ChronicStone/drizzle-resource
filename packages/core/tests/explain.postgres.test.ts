import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { createQueryEngine, formatExplain } from "../index.js";
import type { ExplainReport, QueryFilterNode, QueryRequestInput } from "../index.js";
import { createObserveFixture, pageRequest } from "./observe-fixture.js";

const fixture = createObserveFixture({ rows: 300_000 });
const { ordersResource, groupedResource } = fixture;

const is = (key: string, value: unknown): QueryFilterNode => ({
  type: "condition",
  key,
  operator: "is",
  value,
});
const noCount = { mode: "offset", pageIndex: 1, pageSize: 25, count: "none" } as const;

function codes(report: ExplainReport, stage: string) {
  return report.stages
    .filter((entry) => entry.stage === stage)
    .flatMap((entry) => entry.warnings.map((warning) => warning.code));
}

describe.skipIf(!fixture.connectionString)("explain on a 300,000-row table", () => {
  beforeAll(() => fixture.setup(), 180_000);
  afterAll(() => fixture.teardown(), 60_000);

  it("runs nothing without analyze, and reads the count from the plan", async () => {
    fixture.statements.length = 0;
    const report = await ordersResource.explain({ request: pageRequest() });
    expect(report.analyzed).toBe(false);
    expect(report.stages.map((stage) => stage.stage)).toEqual(["count", "ids"]);
    expect(
      report.stages.every((stage) => stage.ms === undefined && stage.rowsRead === undefined),
    ).toBe(true);
    // Every statement the explain sent is an EXPLAIN or a catalog read; no ANALYZE, no transaction.
    const sent = fixture.statements.filter((statement) => !statement.includes("pg_catalog"));
    expect(sent.every((statement) => /^explain \(verbose, format json\)/.test(statement))).toBe(
      true,
    );
    expect(codes(report, "count")).toEqual(["full-count"]);
    expect(report.stages[0]!.warnings[0]).toMatchObject({
      basis: "estimated",
      fix: 'count: "capped" stops after 10,001 rows and shows "10,000+" instead',
    });
    expect(report.stages[0]!.warnings[0]!.message).toMatch(
      /^expects to read about 300,000 rows to return one number$/,
    );
  });

  it("measures an exact count with analyze, and a capped count is not a full count", async () => {
    const exact = await ordersResource.explain({ request: pageRequest(), analyze: true });
    const count = exact.stages.find((stage) => stage.stage === "count")!;
    expect(count.warnings[0]).toMatchObject({
      code: "full-count",
      message: "reads 300,000 rows to return one number",
      basis: "measured",
    });
    expect(count.rowsRead).toBe(300_000);
    expect(count.rowsReturned).toBe(1);
    expect(count.ms).toBeGreaterThan(0);
    const ids = exact.stages.find((stage) => stage.stage === "ids")!;
    expect(ids.warnings).toEqual([]);
    expect(ids.rowsReturned).toBe(25);
    expect(ids.summary).toMatch(/^index orders_created_at_id_idx, 25 rows read$/);

    const capped = await ordersResource.explain({
      request: pageRequest({ pagination: { ...noCount, count: "capped" } }),
      analyze: true,
    });
    expect(codes(capped, "count")).toEqual([]);
    expect(capped.stages.find((stage) => stage.stage === "count")!.rowsRead).toBe(10_001);
  });

  it("warns about a deep offset from the request, and advises cursor pagination", async () => {
    const report = await ordersResource.explain({
      request: pageRequest({ pagination: { ...noCount, pageIndex: 4_000, pageSize: 50 } }),
    });
    expect(report.stages[0]!.warnings).toHaveLength(1);
    expect(report.stages[0]!.warnings[0]).toMatchObject({
      code: "deep-offset",
      basis: "estimated",
      message:
        "page 4,000 skips 199,950 rows to return 50: PostgreSQL reads and discards every row before the page",
      fix: 'use cursor pagination (pagination: { mode: "cursor" }): it starts after the last row of the previous page, at any depth',
    });
    const noCursor = await fixture.scopedResource.explain({
      request: pageRequest({ pagination: { ...noCount, pageIndex: 4_000, pageSize: 50 } }),
      context: { region: "eu" },
    });
    expect(noCursor.stages[0]!.warnings[0]!.fix).toContain("allow cursor pagination");
    // A cursor page at any depth reads the page only.
    const cursor = await ordersResource.explain({
      request: pageRequest({
        pagination: { mode: "cursor", cursor: null, pageSize: 50, count: "none" },
      }),
      analyze: true,
    });
    expect(cursor.stages[0]!.warnings).toEqual([]);
  });

  it("finds a filter that walks the whole sort index, which the planner thought cheap", async () => {
    const request = pageRequest({
      pagination: noCount,
      filters: [is("a", 0), is("b", 1)],
    });
    const planned = await ordersResource.explain({ request });
    // The planner believes a third of the rows match: nothing to warn about before running it.
    expect(codes(planned, "ids")).toEqual([]);
    const measured = await ordersResource.explain({ request, analyze: true });
    const [walk] = measured.stages[0]!.warnings;
    expect(walk).toMatchObject({
      code: "index-walk",
      message:
        "walks 300,000 rows of orders_created_at_id_idx to find 0 matching rows: the filter is checked row by row after the index",
      basis: "measured",
    });
    expect(walk!.fix).toContain("add an index that starts with the filtered columns");
    expect(measured.stages[0]!.rowsRead).toBe(300_000);
    expect(measured.stages[0]!.rowsReturned).toBe(0);
  });

  it("finds a row estimate that is far off, because two columns move together", async () => {
    const request = pageRequest({ filters: [is("c", 3), is("d", 3)] });
    const report = await ordersResource.explain({ request, analyze: true });
    const [estimate] = report.stages
      .find((stage) => stage.stage === "count")!
      .warnings.filter((warning) => warning.code === "misestimate");
    expect(estimate!.message).toMatch(
      /^PostgreSQL expected [\d,]+ rows from orders but got 15,000 \(\d+x more\), so it can pick a plan that is slow at this size$/,
    );
    expect(estimate!.fix).toMatch(/^run ANALYZE orders;/);
    // Only a measurement can show it.
    expect(codes(await ordersResource.explain({ request }), "count")).not.toContain("misestimate");
  });

  it("finds a filter that no index serves, in the plan and in the measurement", async () => {
    const request = pageRequest({ filters: [is("amount", 12_345)] });
    for (const analyze of [false, true]) {
      const report = await ordersResource.explain({ request, analyze });
      for (const stage of ["ids", "count"]) {
        expect(codes(report, stage)).toContain("seq-scan");
      }
      const [warning] = report.stages[1]!.warnings;
      expect(warning!.message).toMatch(
        /^reads (about )?300,00\d rows of orders to keep (about )?\d+: it checks the filter \(orders\.amount = 12345\) on every row$/,
      );
      expect(warning!.fix).toBe("add an index on the filtered column(s) of orders");
    }
  });

  it("finds a sort through a relation", async () => {
    const report = await ordersResource.explain({
      request: pageRequest({ sorting: [{ key: "customer.name", dir: "asc" }] }),
      analyze: true,
    });
    const [warning] = report.stages.find((stage) => stage.stage === "ids")!.warnings;
    expect(warning).toMatchObject({
      code: "relation-sort",
      message:
        "sorting by customer.name joins every matching row of orders to the related table before it can sort (300,000 rows sorted)",
      fix: 'copy customer.name onto orders and sort by the copy, or add "customer.name" to sort.disabled',
    });
  });

  it("finds facets that share one GROUPING SETS statement", async () => {
    const report = await groupedResource.explain({
      request: pageRequest({
        pagination: { ...noCount, count: "capped" },
        facets: [{ key: "status" }, { key: "region" }, { key: "customer.country" }],
      }),
      analyze: true,
    });
    const facets = report.stages.filter((stage) => stage.stage === "facets");
    expect(facets).toHaveLength(2);
    const shared = facets.find((stage) => stage.label?.includes("GROUPING SETS"))!;
    expect(shared.warnings[0]).toMatchObject({
      code: "single-cpu-facets",
      message:
        "2 facets (status, region) share one GROUPING SETS statement, which PostgreSQL runs on one CPU while it reads 300,000 rows",
      fix: "set query.facets.splitAbove to a number of rows: above it each facet runs as its own statement, which can use parallel workers",
    });
    expect(facets.find((stage) => stage !== shared)!.warnings).toEqual([]);
    expect(formatExplain(report)).toContain("fix: set query.facets.splitAbove");
  });

  it("runs the facets of a big table without GROUPING SETS, with nothing to warn about", async () => {
    const report = await ordersResource.explain({
      request: pageRequest({
        pagination: { ...noCount, count: "exact" },
        facets: [{ key: "status" }, { key: "region" }, { key: "customer.country" }],
      }),
      analyze: true,
    });
    const facets = report.stages.filter((stage) => stage.stage === "facets");
    // The two low-cardinality root facets share one parallel scan; the relation has its own.
    expect(facets.map((stage) => stage.label)).toEqual([
      "customer.country",
      "status, region; one scan groups the rows by every facet's column, then each facet sums those groups",
    ]);
    expect(facets.flatMap((stage) => stage.warnings.map((warning) => warning.code))).toEqual([]);
    expect(report.stages.filter((stage) => stage.stage === "count")).toHaveLength(1);
    // An unfiltered request is split on the table's cached row estimate alone: no EXPLAIN.
    expect(report.planning.every((entry) => !entry.sql.startsWith("explain"))).toBe(true);
  });

  it("explains a summary and a facet with its empty-count statement", async () => {
    const report = await ordersResource.explain({
      request: pageRequest({
        pagination: noCount,
        facets: [{ key: "region", missing: true }],
      }),
      summary: true,
    });
    // in the order the request runs them: the summary, the facets, then the page
    expect(report.stages.map((stage) => stage.stage)).toEqual([
      "summary",
      "facets",
      "facets",
      "ids",
    ]);
    expect(report.stages.some((stage) => stage.label?.includes("rows where region is empty"))).toBe(
      true,
    );
  });

  it("runs analyze in a read-only transaction that is rolled back", async () => {
    fixture.statements.length = 0;
    await ordersResource.explain({ request: pageRequest(), analyze: true });
    const sent = fixture.statements.map((statement) => statement.toLowerCase());
    expect(sent[0]).toMatch(/^begin/);
    expect(sent).toContain("rollback");
    expect(sent).not.toContain("commit");
    expect(
      sent.some((statement) => statement.startsWith("explain (analyze, buffers, verbose")),
    ).toBe(true);
  });

  it("shows an estimated count as the plan it is read from", async () => {
    const report = await ordersResource.explain({
      request: pageRequest({ pagination: { ...noCount, count: "estimated" } }),
    });
    expect(report.stages.map((stage) => stage.stage)).toEqual(["count", "ids"]);
    expect(report.stages[0]!.label).toBe(
      "the count is the planner's row estimate for this statement, nothing is counted",
    );
    expect(report.stages[0]!.sql).not.toMatch(/count\(\*\)/);
  });

  it("advises the expression index for a text filter, and the advice clears the warning", async () => {
    const request = pageRequest({ filters: [is("status", "zzz")] });
    const flagged = (report: ExplainReport) =>
      report.stages
        .flatMap((stage) => stage.warnings)
        .filter((warning) => warning.code === "seq-scan" || warning.code === "index-walk");
    for (const analyze of [false, true]) {
      const before = flagged(await ordersResource.explain({ request, analyze }));
      expect(before.length).toBeGreaterThan(0);
      for (const warning of before) expect(warning.fix).toContain("lower(status)");
    }
    await fixture.db.execute(
      sql`create index orders_lower_status_idx on ${fixture.orders} (lower(status))`,
    );
    try {
      await fixture.db.execute(sql`analyze ${fixture.orders}`);
      const after = await ordersResource.explain({ request, analyze: true });
      expect(flagged(after)).toEqual([]);
      expect(after.stages[0]!.rowsRead).toBeLessThan(10);
    } finally {
      await fixture.db.execute(
        sql`drop index ${sql.identifier(fixture.schemaName)}.orders_lower_status_idx`,
      );
    }
  });

  it("does not send an estimate on a text expression to ANALYZE", async () => {
    const report = await ordersResource.explain({
      request: pageRequest({ filters: [is("status", "paid")] }),
      analyze: true,
    });
    const estimate = report.stages
      .flatMap((stage) => stage.warnings)
      .find((warning) => warning.code === "misestimate")!;
    expect(estimate.fix).toMatch(
      /^PostgreSQL keeps no statistics on lower\(status\), so ANALYZE cannot fix/,
    );
  });

  it("leaves a sort through a relation alone when almost nothing matches", async () => {
    const report = await ordersResource.explain({
      request: pageRequest({
        filters: [is("id", 5)],
        sorting: [{ key: "customer.name", dir: "asc" }],
      }),
      analyze: true,
    });
    expect(codes(report, "ids")).not.toContain("relation-sort");
  });

  it("finds the full count in the facets statement that carries it", async () => {
    const report = await groupedResource.explain({
      request: pageRequest({ facets: [{ key: "status" }, { key: "region" }] }),
      analyze: true,
    });
    expect(report.stages.map((stage) => stage.stage)).toEqual(["facets", "ids"]);
    const found = report.stages[0]!.warnings.find((warning) => warning.code === "full-count")!;
    expect(found.message).toBe(
      "the exact count rides in this facets statement, which reads 300,000 rows to produce it",
    );
    expect(found.fix).toContain('count: "capped"');
  });

  it("finds the full count in a statement of its own when the facets are split", async () => {
    const report = await ordersResource.explain({
      request: pageRequest({ facets: [{ key: "status" }, { key: "region" }] }),
      analyze: true,
    });
    // status and region share one single-pass statement
    expect(report.stages.map((stage) => stage.stage)).toEqual(["count", "facets", "ids"]);
    const count = report.stages.find((stage) => stage.stage === "count")!;
    expect(count.warnings.map((warning) => warning.code)).toEqual(["full-count"]);
    expect(count.warnings[0]!.message).toMatch(/rows to return one number$/);
    expect(
      report.stages
        .filter((stage) => stage.stage === "facets")
        .flatMap((stage) => stage.warnings.map((warning) => warning.code)),
    ).toEqual([]);
  });

  describe("a search chosen by its probe", () => {
    const searchRequest = (
      count: "none" | "capped" | "exact",
      value = "ref-29999",
      extra: Partial<QueryRequestInput<any>> = {},
    ) =>
      pageRequest({
        pagination: { mode: "offset", pageIndex: 1, pageSize: 25, count },
        search: { value, fields: ["reference", "customer.name"] },
        ...extra,
      });
    const exactAllowed = fixture.engine.defineResource("orders", {
      relations: { customer: true },
      query: {
        pagination: { maxCount: "exact", modes: ["offset"] },
        facets: { allowed: ["status"] },
        search: { allowed: ["reference", "customer.name"] },
      },
    });
    const compared = new Set(["ids", "count", "facets", "summary"]);
    const ranBy = async (request: QueryRequestInput<any>) => {
      fixture.events.length = 0;
      await exactAllowed.query({ request });
      return fixture.events
        .filter((event) => compared.has(event.stage))
        .map((event) => `${event.stage}: ${event.sql}`);
    };

    it("lists the probe and both page plans without running anything", async () => {
      const report = await exactAllowed.explain({ request: searchRequest("none") });
      expect(report.stages.map((stage) => [stage.stage, stage.search, stage.label])).toEqual([
        [
          "count",
          "probe",
          "search probe; counts the matches through the trigram indexes, up to 10,001",
        ],
        ["ids", "indexed", "indexed plan; runs when the probe finds at most 10,000 matches"],
        ["ids", "ordinary", "ordinary plan; runs when the probe finds more than 10,000 matches"],
      ]);
      expect(report.notes.join("\n")).toContain(
        "search: a probe counts the matches through the trigram indexes, up to 10,001",
      );
      expect(report.stages.every((stage) => stage.ms === undefined)).toBe(true);
    });

    for (const [value, plan] of [
      ["ref-29999", "indexed"],
      ["ref", "ordinary"],
    ] as const) {
      for (const count of ["none", "capped", "exact"] as const) {
        it(`${value}, ${count} count: analyze runs what query runs, the page on the ${plan} plan`, async () => {
          const request = searchRequest(count, value);
          const ran = await ranBy(request);
          const report = await exactAllowed.explain({ request, analyze: true });
          // the same statements, in the same order
          expect(report.stages.map((stage) => `${stage.stage}: ${stage.sql}`)).toEqual(ran);
          const page = report.stages.filter((stage) => stage.stage === "ids");
          expect(page.map((stage) => stage.search)).toEqual([plan]);
          expect(report.stages[0]!.search).toBe("probe");
          expect(report.notes.join("\n")).toContain(
            plan === "indexed" ? "sorts them all (indexed plan)" : "walks the sort index",
          );
        });
      }
    }

    it("runs facets once, on the plan the probe selects, after the probe", async () => {
      const request = searchRequest("capped", "ref-29999", { facets: [{ key: "status" }] });
      const ran = await ranBy(request);
      fixture.statements.length = 0;
      const report = await exactAllowed.explain({ request, analyze: true });
      expect(report.stages.map((stage) => `${stage.stage}: ${stage.sql}`)).toEqual(ran);
      const facets = report.stages.filter((stage) => stage.stage === "facets");
      expect(facets).toHaveLength(1);
      // the probe finds a few matches: the facet reads them through the trigram indexes
      expect(facets[0]!.search).toBe("indexed");
      expect(facets[0]!.sql.includes(" union ")).toBe(true);
      // Every stage is one EXPLAIN ANALYZE: no statement runs twice for the report.
      const analyzed = fixture.statements.filter((statement) =>
        statement.startsWith("explain (analyze"),
      );
      expect(analyzed).toHaveLength(report.stages.length);
    });

    it("fails where query fails when the connection's own statement_timeout cancels it", async () => {
      const limited = new Pool({ connectionString: fixture.connectionString, max: 1 });
      try {
        const engine = createQueryEngine({
          db: drizzle({ client: limited, relations: fixture.relationsGraph }),
          schema: fixture.schema,
          relations: fixture.relationsGraph,
        });
        const resource = engine.defineResource("orders", {
          relations: { customer: true },
          query: {
            pagination: { maxCount: "exact", modes: ["offset"] },
            search: { allowed: ["reference", "customer.name"] },
          },
        });
        // A common term sorted through a relation is slow, by far more than 10 ms.
        const request = searchRequest("none", "ref", {
          sorting: [{ key: "customer.name", dir: "asc" }],
        });
        await resource.query({ request }).catch(() => undefined);
        await limited.query("set statement_timeout = 10");
        for (const run of [
          () => resource.explain({ request, analyze: true }),
          () => resource.query({ request }),
        ]) {
          await expect(run()).rejects.toMatchObject({ cause: { code: "57014" } });
        }
      } finally {
        await limited.end();
      }
    });
  });

  describe('with facets.whenCapped: "skip"', () => {
    const skipping = fixture.engine.defineResource("orders", {
      query: {
        pagination: { maxCount: "exact", modes: ["offset"], countCap: 100 },
        facets: { allowed: ["status", "region"], whenCapped: "skip" },
      },
    });
    const capped = (extra: Partial<QueryRequestInput<any>> = {}) =>
      pageRequest({
        pagination: { ...noCount, count: "capped" },
        facets: [{ key: "status" }],
        ...extra,
      });

    it("keeps a conditional note without analyze", async () => {
      const report = await skipping.explain({ request: capped() });
      expect(report.stages.map((stage) => stage.stage)).toEqual(["count", "facets", "ids"]);
      expect(report.notes.join("\n")).toContain(
        'facets.whenCapped is "skip": the facets above are skipped when the count passes 100',
      );
    });

    it("drops the facets when the measured count passes the cap, as query does", async () => {
      const request = capped();
      fixture.events.length = 0;
      await skipping.query({ request });
      const ran = fixture.events
        .filter((event) => ["count", "ids", "facets"].includes(event.stage))
        .map((event) => `${event.stage}: ${event.sql}`)
        .toSorted();
      fixture.statements.length = 0;
      const report = await skipping.explain({ request, analyze: true });
      expect(report.stages.map((stage) => stage.stage)).toEqual(["count", "ids"]);
      expect(report.stages.map((stage) => `${stage.stage}: ${stage.sql}`).toSorted()).toEqual(ran);
      expect(report.notes.join("\n")).toMatch(
        /facets\.whenCapped is "skip" and the count passes 100 \(it read 101 rows\): query skips the facets, so they are not run here/,
      );
      expect(report.notes.join("\n")).not.toContain("the facets above are skipped when");
      // the skipped facets were never sent to the database
      expect(fixture.statements.filter((statement) => statement.includes("facet_buckets"))).toEqual(
        [],
      );
    });

    it("keeps the facets when the measured count stays within the cap", async () => {
      const request = capped({ filters: [is("id", 5)] });
      const report = await skipping.explain({ request, analyze: true });
      expect(report.stages.map((stage) => stage.stage)).toEqual(["count", "facets", "ids"]);
      expect(report.notes.join("\n")).toContain(
        'facets.whenCapped is "skip", but the count stays within 100: query runs the facets',
      );
    });
  });

  describe("a count of 0", () => {
    for (const count of ["exact", "capped", "none"] as const) {
      it(`${count}: query returns before the page, and so does analyze`, async () => {
        const request = pageRequest({
          pagination: { mode: "offset", pageIndex: 1, pageSize: 25, count },
          search: { value: "no-such-reference", fields: ["reference", "customer.name"] },
        });
        fixture.events.length = 0;
        const result = await ordersResource.query({ request });
        expect(result.rows).toEqual([]);
        // With no count asked, the search probe is the count that finds 0.
        expect((result.pageInfo as { rowCount: number | null }).rowCount).toBe(
          count === "none" ? null : 0,
        );
        expect(fixture.events.some((event) => event.stage === "ids")).toBe(false);
        const report = await ordersResource.explain({ request, analyze: true });
        expect(report.stages.some((stage) => stage.stage === "ids")).toBe(false);
        expect(report.stages.some((stage) => stage.stage === "count")).toBe(true);
        expect(report.notes.join("\n")).toContain(
          "the count is 0, so query returns before it runs the page",
        );
        // without analyze the count is unknown: the page is listed
        const plain = await ordersResource.explain({ request });
        expect(plain.stages.some((stage) => stage.stage === "ids")).toBe(true);
      });
    }
  });

  it("advises a trigram index for a substring filter, and the advised index clears the walk", async () => {
    const request = pageRequest({
      filters: [{ type: "condition", key: "status", operator: "contains", value: "zzz" }],
    });
    const flagged = (report: ExplainReport) =>
      report.stages
        .flatMap((stage) => stage.warnings)
        .filter((warning) => warning.code === "seq-scan" || warning.code === "index-walk");
    const before = flagged(await ordersResource.explain({ request, analyze: true }));
    expect(before.length).toBeGreaterThan(0);
    for (const warning of before) {
      expect(warning.fix).toContain("USING gin (lower(status) gin_trgm_ops)");
    }
    await fixture.db.execute(
      sql`create index orders_status_trgm_idx on ${fixture.orders} using gin (lower(status) gin_trgm_ops)`,
    );
    try {
      await fixture.db.execute(sql`analyze ${fixture.orders}`);
      expect(flagged(await ordersResource.explain({ request, analyze: true }))).toEqual([]);
    } finally {
      await fixture.db.execute(
        sql`drop index ${sql.identifier(fixture.schemaName)}.orders_status_trgm_idx`,
      );
    }
  });

  it("explains inside a caller's transaction with the same probe, and leaves it usable", async () => {
    const request = pageRequest({
      pagination: noCount,
      search: { value: "ref-29999", fields: ["reference", "customer.name"] },
    });
    const report = await fixture.db.transaction(async (transaction) => {
      const explained = await ordersResource.explain({ request, db: transaction, analyze: true });
      const result = await transaction.execute<{ one: number }>(sql`select 1 as one`);
      expect(result.rows[0]!.one).toBe(1);
      return explained;
    });
    expect(report.stages.filter((stage) => stage.stage === "ids")).toHaveLength(1);
    expect(report.stages[0]!.search).toBe("probe");
    expect(report.analyzed).toBe(true);
  });

  it("explains concurrent requests independently", async () => {
    const requests = [
      pageRequest({ pagination: { ...noCount, pageIndex: 4_000, pageSize: 50 } }),
      pageRequest({ filters: [is("amount", 12_345)] }),
      pageRequest({ sorting: [{ key: "customer.name", dir: "asc" }] }),
      pageRequest({ facets: [{ key: "status" }, { key: "region" }] }),
    ];
    const alone = [];
    for (const request of requests) alone.push(await ordersResource.explain({ request }));
    const together = await Promise.all([
      ...requests.map((request) => ordersResource.explain({ request })),
      ordersResource.query({ request: pageRequest() }),
      ...requests.map((request) => ordersResource.explain({ request, analyze: true })),
    ]);
    const warnings = (report: ExplainReport) =>
      report.stages.map((stage) => [stage.stage, stage.warnings.map((warning) => warning.code)]);
    for (const [index, report] of alone.entries()) {
      expect(warnings(together[index] as ExplainReport)).toEqual(warnings(report));
    }
    for (const index of requests.keys()) {
      const measured = together[requests.length + 1 + index] as ExplainReport;
      expect(measured.shape).toBe(alone[index]!.shape);
      expect(measured.analyzed).toBe(true);
    }
  });

  it("refuses a resource whose ids come from your own statement", async () => {
    const custom = fixture.engine.defineResource("orders", {
      strategy: { ids: async () => ({ ids: [], pageInfo: {} as never }) },
    });
    await expect(custom.explain({ request: pageRequest() })).rejects.toThrow(
      'explain() cannot explain resource "orders": its strategy.ids runs your own statements',
    );
  });

  it("prints the report for the console", async () => {
    const request: QueryRequestInput<any> = pageRequest({
      filters: [is("c", 3), is("d", 3)],
      facets: [{ key: "status" }, { key: "region" }],
    });
    const report = await ordersResource.explain({ request, analyze: true });
    const printed = formatExplain(report);
    expect(printed.split("\n")[0]).toBe(
      "orders · filter c:is,d:is · sort createdAt desc · facets region:exclude-self,status:exclude-self · offset · count exact",
    );
    expect(printed).toMatch(/\n {2}ids {5}\S+ ms +/);
    // The exact count rides in the facets statement, so there is no count stage of its own.
    expect(report.stages.map((stage) => stage.stage)).toEqual(["facets", "ids"]);
    expect(printed).toContain("fix: run ANALYZE orders;");
    expect(printed).not.toContain("plan only");
  });
});
