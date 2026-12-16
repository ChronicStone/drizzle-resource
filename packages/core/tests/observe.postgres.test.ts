import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { createQueryEngine } from "../index.js";
import type { QueryEvent, QueryRequestInput } from "../index.js";
import { createObserveFixture, pageRequest } from "./observe-fixture.js";

let hookMode: "ok" | "throw" | "reject" = "ok";
const fixture = createObserveFixture({
  rows: 20_000,
  onQuery: () => {
    if (hookMode === "throw") throw new Error("hook failed");
    // Returned to the engine as is: a rejection must be swallowed there, not left unhandled.
    if (hookMode === "reject") return Promise.reject(new Error("hook rejected"));
  },
});
const { events, ordersResource, groupedResource } = fixture;

const stages = () => events.map((event) => event.stage);

describe.skipIf(!fixture.connectionString)("onQuery on PostgreSQL", () => {
  beforeAll(() => fixture.setup(), 120_000);
  afterAll(() => fixture.teardown(), 60_000);
  beforeEach(() => {
    events.length = 0;
  });

  it("reports a cross-table search: the probe, then the page, with no plan estimates", async () => {
    await ordersResource.query({
      request: pageRequest({
        pagination: { mode: "offset", pageIndex: 1, pageSize: 10, count: "none" },
        search: { value: "ref-1999", fields: ["reference", "customer.name"] },
      }),
    });
    // The plan events are the index catalog reads, once per table; no plan is estimated.
    const plans = events.filter((event) => event.stage === "plan");
    expect(plans.some((event) => /^explain/.test(event.sql))).toBe(false);
    expect(stages().slice(-3)).toEqual(["count", "ids", "rows"]);
    expect(events.find((event) => event.stage === "count")!.sql).toContain(" union ");
    expect(events[0]!.shape).toContain("search customer.name,reference");
  });

  it("reports an exact count, the ids and the rows of an offset page", async () => {
    const result = await ordersResource.query({ request: pageRequest() });
    // The count and the page run at the same time: they report in the order they finish.
    expect(stages().slice(0, 2).toSorted()).toEqual(["count", "ids"]);
    expect(stages()[2]).toBe("rows");
    expect(Object.fromEntries(events.map((event) => [event.stage, event.rows]))).toEqual({
      count: 1,
      // the page reads one row more: it runs before the count tells whether a next page exists
      ids: 26,
      rows: 25,
    });
    expect(result.rows).toHaveLength(25);
    for (const event of events) {
      expect(event.resource).toBe("orders");
      expect(event.shape).toBe("orders · sort createdAt desc · offset · count exact");
      expect(event.shapeKey.count).toBe("exact");
      expect(event.ms).toBeGreaterThanOrEqual(0);
      expect(event.error).toBeUndefined();
    }
    expect(events.find((event) => event.stage === "count")!.sql).toContain("count(*)");
  });

  it("reports a capped count as a bounded statement", async () => {
    await ordersResource.query({
      request: pageRequest({
        pagination: { mode: "offset", pageIndex: 1, pageSize: 10, count: "capped" },
      }),
    });
    expect(stages().slice(0, 2).toSorted()).toEqual(["count", "ids"]);
    const count = events.find((event) => event.stage === "count")!;
    expect(count.sql).toMatch(/limit \$\d+\) "capped_matching_ids"/);
    expect(count.shape).toContain("count capped");
  });

  it("reports the planner estimate of an estimated count as a plan", async () => {
    await ordersResource.query({
      request: pageRequest({
        pagination: { mode: "offset", pageIndex: 1, pageSize: 10, count: "estimated" },
      }),
    });
    expect(stages().slice(0, 2).toSorted()).toEqual(["ids", "plan"]);
    expect(events.find((event) => event.stage === "plan")!.sql).toMatch(
      /^explain \(format json\) select/,
    );
  });

  it("reports a cursor page without a count", async () => {
    await ordersResource.query({
      request: pageRequest({
        pagination: { mode: "cursor", cursor: null, pageSize: 10, count: "none" },
      }),
    });
    expect(stages()).toEqual(["ids", "rows"]);
    expect(events[0]!.rows).toBe(11);
    expect(events[0]!.shape).toBe("orders · sort createdAt desc · cursor · count none");
  });

  it("reports facets, one statement per group of facets and one for a relation", async () => {
    await groupedResource.query({
      request: pageRequest({
        facets: [{ key: "status" }, { key: "region" }, { key: "customer.country" }],
      }),
    });
    const facets = events.filter((event) => event.stage === "facets");
    expect(facets).toHaveLength(2);
    expect(facets.some((event) => event.sql.includes("grouping sets"))).toBe(true);
    // Besides the facets: the page, and the cached catalog reads that weigh the relation facet.
    expect(stages().filter((stage) => stage !== "facets" && stage !== "plan")).toEqual([
      "ids",
      "rows",
    ]);
    for (const planning of events.filter((event) => event.stage === "plan")) {
      expect(planning.sql).toMatch(/reltuples|pg_stats/);
    }
    expect(facets[0]!.shape).toContain(
      "facets customer.country:exclude-self,region:exclude-self,status:exclude-self",
    );
  });

  it("reports the estimates that decide how facets run, and splits them without GROUPING SETS", async () => {
    const split = fixture.engine.defineResource("orders", {
      relations: { customer: true },
      query: {
        pagination: { maxCount: "exact", modes: ["offset"] },
        // The fixture table has 20,000 rows.
        facets: { allowed: ["status", "region", "customer.country"], splitAbove: 10_000 },
      },
    });
    await split.query({
      request: pageRequest({
        facets: [{ key: "status" }, { key: "region" }, { key: "customer.country" }],
      }),
    });
    const facets = events.filter((event) => event.stage === "facets");
    // status and region in one single-pass statement, customer.country in its own
    expect(facets).toHaveLength(2);
    expect(facets.some((event) => event.sql.includes("grouping sets"))).toBe(false);
    expect(facets.filter((event) => event.sql.includes('"facet_base"'))).toHaveLength(1);
    // Only catalog reads decide (cached per database, so an earlier request may have made them).
    const planning = events.filter((event) => event.stage === "plan");
    expect(planning.filter((event) => event.sql.includes("reltuples")).length).toBeLessThanOrEqual(
      1,
    );
    expect(planning.every((event) => /reltuples|pg_stats/.test(event.sql))).toBe(true);
    expect(stages().filter((stage) => stage === "count")).toHaveLength(1);
  });

  it("reports a summary", async () => {
    await ordersResource.query({
      request: pageRequest({
        pagination: { mode: "offset", pageIndex: 1, pageSize: 10, count: "none" },
      }),
      summary: true,
    });
    expect(stages()).toEqual(["summary", "ids", "rows"]);
    expect(events[0]!.sql).toContain("sum(");
  });

  it("reports the cursor statements of a scan", async () => {
    await ordersResource.scan({ batchSize: 7000, request: { filters: [] } }, async (batches) => {
      let seen = 0;
      for await (const batch of batches) seen += batch.rows.length;
      return seen;
    });
    const scan = events.filter((event) => event.stage === "scan");
    expect(scan[0]!.sql).toMatch(/^declare "resource_scan_/);
    expect(scan.filter((event) => event.sql.startsWith("fetch forward 7000"))).toHaveLength(3);
    expect(scan.at(-1)!.sql).toMatch(/^close "resource_scan_/);
    expect(stages().filter((stage) => stage === "rows")).toHaveLength(3);
  });

  it("explains exactly the statements the engine runs", async () => {
    const requests: Array<[QueryRequestInput<any>, boolean?]> = [
      [pageRequest()],
      [pageRequest({ pagination: { mode: "offset", pageIndex: 3, pageSize: 5, count: "none" } })],
      [
        pageRequest({
          pagination: { mode: "offset", pageIndex: 1, pageSize: 10, count: "capped" },
          filters: [{ type: "condition", key: "status", operator: "is", value: "paid" }],
        }),
      ],
      [
        pageRequest({
          facets: [{ key: "status" }, { key: "region" }, { key: "customer.country" }],
        }),
      ],
      [pageRequest(), true],
      [pageRequest({ sorting: [{ key: "customer.name", dir: "asc" }] })],
      [
        pageRequest({
          pagination: { mode: "cursor", cursor: null, pageSize: 10, count: "none" },
          facets: [{ key: "status", mode: "include-self", limit: 3, missing: true }],
        }),
      ],
    ];
    const compared = new Set(["ids", "count", "facets", "summary"]);
    for (const [request, summary] of requests) {
      events.length = 0;
      await ordersResource.query({ request, summary });
      const ran = events
        .filter((event) => compared.has(event.stage))
        .map((event) => `${event.stage}: ${event.sql}`)
        .toSorted();
      const report = await ordersResource.explain({ request, summary });
      expect(report.stages.map((stage) => `${stage.stage}: ${stage.sql}`).toSorted()).toEqual(ran);
      expect(report.shape).toBe(events[0]!.shape);
      expect(report.shapeKey).toEqual(events[0]!.shapeKey);
    }
  });

  it("keeps parameter values out of every statement and shape", async () => {
    const secret = "zz-secret-value-731";
    const needle = "needle-secret-482";
    await ordersResource.query({
      request: pageRequest({
        filters: [
          { type: "condition", key: "status", operator: "is", value: secret },
          { type: "condition", key: "reference", operator: "contains", value: secret },
          {
            type: "condition",
            key: "amount",
            operator: "between",
            value: { from: 777_123, to: 888_456 },
          },
        ],
        search: { value: needle, fields: ["reference", "customer.name"] },
        facets: [{ key: "status" }],
      }),
      summary: true,
    });
    const first = await ordersResource.query({
      request: pageRequest({
        pagination: { mode: "cursor", cursor: null, pageSize: 5, count: "none" },
      }),
    });
    const cursor = (first.pageInfo as { nextCursor: string }).nextCursor;
    await ordersResource.query({
      request: pageRequest({
        pagination: { mode: "cursor", cursor, pageSize: 5, count: "none" },
      }),
    });
    expect(events.length).toBeGreaterThanOrEqual(6);
    for (const event of events) {
      const printed = JSON.stringify({ ...event, error: undefined });
      for (const value of [secret, needle, "777123", "888456", cursor]) {
        expect(printed).not.toContain(value);
      }
    }
    expect(
      events.filter((event) => event.stage === "ids").every((event) => event.sql.includes("$")),
    ).toBe(true);
    expect(
      events.some((event) =>
        event.shape.includes("filter amount:between,reference:contains,status:is"),
      ),
    ).toBe(true);
  });

  it("gives the same shape to requests that differ only in their values", async () => {
    const shapes = new Set<string>();
    for (const [status, size, index] of [
      ["paid", 10, 1],
      ["new", 50, 2],
      ["x", 5, 3],
    ] as const) {
      events.length = 0;
      await ordersResource.query({
        request: pageRequest({
          pagination: { mode: "offset", pageIndex: index, pageSize: size, count: "exact" },
          filters: [{ type: "condition", key: "status", operator: "is", value: status }],
        }),
      });
      for (const event of events) shapes.add(event.shape);
    }
    expect([...shapes]).toEqual([
      "orders · filter status:is · sort createdAt desc · offset · count exact",
    ]);
  });

  it("leaves the scope out of the shape", async () => {
    await fixture.scopedResource.query({
      request: pageRequest({
        pagination: { mode: "offset", pageIndex: 1, pageSize: 5, count: "none" },
      }),
      context: { region: "eu" },
    });
    expect(events.at(0)!.shape).toBe("orders · sort createdAt desc · offset · count none");
  });

  it("never lets a hook that throws or rejects change a result or leak an unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const collect = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", collect);
    try {
      const request = pageRequest({ facets: [{ key: "status" }] });
      hookMode = "ok";
      const baseline = await ordersResource.query({ request, summary: true });
      for (const mode of ["throw", "reject"] as const) {
        hookMode = mode;
        events.length = 0;
        expect(await ordersResource.query({ request, summary: true })).toEqual(baseline);
        // the hook ran for every statement, and every one of them failed
        expect(events.length).toBeGreaterThanOrEqual(4);
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      hookMode = "ok";
      process.off("unhandledRejection", collect);
    }
    expect(unhandled).toEqual([]);
  });

  it("never lets a hook that throws change a result", async () => {
    const throwing = createQueryEngine({
      db: fixture.db,
      schema: { orders: fixture.orders } as never,
      relations: {} as never,
      onQuery: () => {
        throw new Error("hook failed");
      },
    });
    const rejecting = createQueryEngine({
      db: fixture.db,
      schema: { orders: fixture.orders } as never,
      relations: {} as never,
      onQuery: async () => {
        throw new Error("hook rejected");
      },
    });
    const request = pageRequest();
    const define = (engine: typeof throwing) =>
      engine.defineResource(
        "orders" as never,
        { query: { pagination: { maxCount: "exact", modes: ["offset"] } } } as never,
      ) as any;
    const baseline = await define(
      createQueryEngine({
        db: fixture.db,
        schema: { orders: fixture.orders } as never,
        relations: {} as never,
      }),
    ).query({ request });
    expect(await define(throwing).query({ request })).toEqual(baseline);
    expect(await define(rejecting).query({ request })).toEqual(baseline);
  });
});

export type { QueryEvent };
void sql;
