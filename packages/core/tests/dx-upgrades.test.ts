import { defineRelations, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { PgDialect, index, integer, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vite-plus/test";

import {
  QueryFieldAccessError,
  createQueryEngine,
  defineModel,
  extendView,
  virtual,
} from "../index.js";
import type { QueryRequest } from "../index.js";

const people = pgTable(
  "people",
  {
    id: integer().primaryKey(),
    orgId: text().notNull(),
    name: text().notNull(),
    nickname: text(),
    score: integer(),
    token: uuid(),
    secret: text(),
  },
  (t) => [index("people_org").on(t.orgId, t.id)],
);
const pets = pgTable("pets", {
  id: integer().primaryKey(),
  personId: integer().notNull(),
  label: text().notNull(),
});
const schema = { people, pets };
const relations = defineRelations(schema, (r) => ({
  people: { pets: r.many.pets({ from: r.people.id, to: r.pets.personId }) },
  pets: { person: r.one.people({ from: r.pets.personId, to: r.people.id, optional: false }) },
}));
const mockDb = drizzle.mock({ relations });
/** Runnable enough for strategies: every statement goes through the strategy below. */
const fakeDb = {
  query: { people: { findMany: async () => [] }, pets: { findMany: async () => [] } },
};
const dialect = new PgDialect();

const emptyPage = (request: QueryRequest) => ({
  rows: [],
  pageInfo:
    request.pagination.mode === "cursor"
      ? {
          mode: "cursor" as const,
          pageSize: request.pagination.pageSize,
          nextCursor: null,
          count: "none" as const,
          rowCount: null,
        }
      : {
          mode: "offset" as const,
          pageIndex: request.pagination.pageIndex,
          pageSize: request.pagination.pageSize,
          hasNextPage: false,
          count: "none" as const,
          rowCount: null,
        },
});

const peopleModel = defineModel(schema, "people", {
  private: ["secret"],
  virtual: (table) => ({
    upperName: virtual.text(sql`upper(${table.name})`),
    doubled: virtual.number(sql`${table.score} * 2`),
  }),
});

/** A resource whose strategy records every normalized request and its ORDER BY. */
function capture(
  definition: Record<string, unknown> = {},
  engineOptions: Record<string, unknown> = {},
) {
  const requests: QueryRequest[] = [];
  const orderBys: string[] = [];
  const engine = createQueryEngine({
    db: fakeDb,
    schema,
    relations,
    models: { people: peopleModel },
    ...engineOptions,
  } as any) as any;
  const resource = engine.defineResource("people", {
    relations: { pets: true },
    ...definition,
    strategy: {
      query: async ({ request, utils }: any) => {
        requests.push(request);
        orderBys.push(
          dialect.sqlToQuery(sql.join(utils.compileOrderBy(request.sorting), sql`, `)).sql,
        );
        return emptyPage(request);
      },
      ids: async ({ request }: any) => {
        requests.push(request);
        return { ids: [], pageInfo: emptyPage(request).pageInfo };
      },
    },
  } as never) as any;
  return { resource, requests, orderBys, last: () => requests.at(-1)! };
}

describe("partial requests", () => {
  it("fills every omitted key from the defaults and appends the id tie-breaker", async () => {
    const { resource, last } = capture({ query: { search: { defaults: ["name"] } } });
    await resource.query({});
    expect(last()).toMatchObject({
      pagination: { mode: "offset", pageIndex: 1 },
      sorting: [{ key: "id", dir: "asc" }],
      filters: [],
      search: { value: "", fields: ["name"] },
    });
  });

  it("turns a string search into the default search fields", async () => {
    const { resource, last } = capture({
      query: { search: { defaults: ["name", "nickname"] } },
    });
    await resource.query({ request: { search: "ada" } });
    expect(last().search).toEqual({ value: "ada", fields: ["name", "nickname"] });
  });

  it("calls a filter function with the builder", async () => {
    const { resource, last } = capture();
    await resource.query({
      request: { filters: (f: any) => f.and([f.is("name", "Ada"), f.gt("score", 3)]) },
    });
    expect(last().filters).toEqual([
      {
        type: "group",
        combinator: "and",
        children: [
          { type: "condition", key: "name", operator: "is", value: "Ada" },
          { type: "condition", key: "score", operator: "gt", value: 3 },
        ],
      },
    ]);
  });

  it("infers the pagination mode from the keys given", async () => {
    const { resource, last } = capture({
      query: { pagination: { modes: ["offset", "cursor"] } },
    });
    await resource.query({ request: { pagination: { cursor: null } } });
    expect(last().pagination).toMatchObject({ mode: "cursor", cursor: null });
    await resource.query({ request: { pagination: { pageIndex: 3 } } });
    expect(last().pagination).toMatchObject({ mode: "offset", pageIndex: 3 });
    await resource.query({ request: { pagination: { pageSize: 7 } } });
    expect(last().pagination).toMatchObject({ mode: "offset", pageIndex: 1, pageSize: 7 });
  });
});

describe("engine defaults", () => {
  it("apply under every resource, and a resource setting wins", async () => {
    const engineOptions = { defaults: { pagination: { pageSize: 50 } } };
    const base = capture({}, engineOptions);
    await base.resource.query({});
    expect(base.last().pagination.pageSize).toBe(50);
    expect(base.resource.queryConfig.defaults.pagination.pageSize).toBe(50);

    const own = capture({ query: { defaults: { pagination: { pageSize: 10 } } } }, engineOptions);
    await own.resource.query({});
    expect(own.last().pagination.pageSize).toBe(10);
  });

  it("allow cursor pages only when the default mode is cursor and no modes are set", async () => {
    const cursorOnly = capture({}, { defaults: { pagination: { mode: "cursor" } } });
    expect([...cursorOnly.resource.queryConfig.pagination.modes]).toEqual(["cursor"]);
    await cursorOnly.resource.query({});
    expect(cursorOnly.last().pagination).toMatchObject({ mode: "cursor", cursor: null });

    const both = capture(
      {},
      { defaults: { pagination: { mode: "cursor", modes: ["offset", "cursor"] } } },
    );
    expect([...both.resource.queryConfig.pagination.modes]).toEqual(["offset", "cursor"]);
  });

  it("merge validation and facets defaults", () => {
    const { resource } = capture(
      { query: { facets: { allowed: ["name"] } } },
      { defaults: { validation: { maxPageSize: 40 }, facets: { whenCapped: "skip" } } },
    );
    expect(resource.queryConfig.validation.maxPageSize).toBe(40);
    expect(resource.queryConfig.facets.whenCapped).toBe("skip");
  });
});

describe("sort.nulls", () => {
  it("resolves the engine default and the resource map", () => {
    const { resource } = capture(
      { query: { sort: { nulls: { nickname: "first" } } } },
      { defaults: { sort: { nulls: "last" } } },
    );
    expect(resource.queryConfig.sort.nulls).toEqual({
      default: "last",
      fields: { nickname: "first" },
    });
    const own = capture(
      { query: { sort: { nulls: "first" } } },
      { defaults: { sort: { nulls: "last" } } },
    );
    expect(own.resource.queryConfig.sort.nulls).toEqual({ default: "first", fields: {} });
  });

  it("rejects unknown fields and invalid values", () => {
    expect(() => capture({ query: { sort: { nulls: { missing: "first" } } } })).toThrow(
      'Unknown sort nulls field "missing" for resource "people"',
    );
    expect(() => capture({ query: { sort: { nulls: { nickname: "top" } } } })).toThrow(
      'Sort nulls for "nickname" on resource "people" must be "first" or "last"',
    );
    expect(() => capture({ query: { sort: { nulls: "top" } } })).toThrow(
      'Sort nulls for resource "people" must be "first", "last" or a map of fields',
    );
    expect(() => capture({}, { defaults: { sort: { nulls: "top" } } })).toThrow(
      'Engine defaults.sort.nulls must be "first" or "last"',
    );
  });

  it("writes NULLS only for a nullable column whose wish differs from Postgres", async () => {
    const { resource, orderBys } = capture({
      query: { sort: { nulls: { nickname: "first", score: "last" } } },
    });
    await resource.query({
      request: {
        sorting: [
          { key: "nickname", dir: "asc" },
          { key: "score", dir: "desc" },
          { key: "name", dir: "desc" },
        ],
      },
    });
    expect(orderBys.at(-1)).toBe(
      '"people"."nickname" asc nulls first, "people"."score" desc nulls last, "people"."name" desc, "people"."id" desc',
    );
    // The Postgres default (asc → last, desc → first) needs no clause.
    await resource.query({
      request: {
        sorting: [
          { key: "nickname", dir: "desc" },
          { key: "score", dir: "asc" },
        ],
      },
    });
    expect(orderBys.at(-1)).toBe(
      '"people"."nickname" desc, "people"."score" asc, "people"."id" asc',
    );
  });

  it("applies the default to every nullable column, never to a not-null one", async () => {
    const { resource, orderBys } = capture({ query: { sort: { nulls: "first" } } });
    await resource.query({
      request: {
        sorting: [
          { key: "score", dir: "asc" },
          { key: "name", dir: "asc" },
        ],
      },
    });
    expect(orderBys.at(-1)).toBe(
      '"people"."score" asc nulls first, "people"."name" asc, "people"."id" asc',
    );
  });
});

describe("defaultView", () => {
  const views = {
    list: { select: { id: true, name: true } },
    detail: { select: { id: true, name: true, pets: true } },
  };

  it("resolves a single name for both operations, or a map", () => {
    expect(capture({ views, defaultView: "list" }).resource.defaultViews).toEqual({
      query: "list",
      findById: "list",
    });
    expect(capture({ views, defaultView: { findById: "detail" } }).resource.defaultViews).toEqual({
      findById: "detail",
    });
    expect(capture({ views }).resource.defaultViews).toBeUndefined();
  });

  it("rejects unknown views, operations and the hydration conflict", () => {
    expect(() => capture({ views, defaultView: "missing" })).toThrow(
      'Unknown default view "missing" for resource "people"',
    );
    expect(() => capture({ views, defaultView: { scan: "list" } })).toThrow(
      'Unknown defaultView operation "scan" for resource "people"',
    );
    expect(() => capture({ views, defaultView: 3 })).toThrow(
      'defaultView for resource "people" must be a view name or { query?, findById? }',
    );
    expect(() =>
      capture({
        views,
        defaultView: { query: "list" },
        hydration: { profiles: { pets: { pets: true } }, defaults: { query: "pets" } },
      }),
    ).toThrow(
      'Resource "people" sets both defaultView.query and hydration.defaults.query: keep one',
    );
  });
});

describe("view queryable and query.access", () => {
  const views = {
    client: {
      select: { id: true, name: true, pets: { select: { label: true } } },
      queryable: "selected",
    },
    narrow: {
      select: { id: true, name: true, nickname: true },
      queryable: { hidden: ["nickname"] },
    },
  };

  it("limits a selected view to its own fields, the id tie-breaker included", async () => {
    const { resource, last } = capture({ views });
    await resource.query({
      view: "client",
      request: {
        sorting: [{ key: "name", dir: "asc" }],
        filters: [{ type: "condition", key: "pets.label", operator: "is", value: "Rex" }],
      },
    });
    expect(last().sorting).toEqual([
      { key: "name", dir: "asc" },
      { key: "id", dir: "asc" },
    ]);
    await expect(
      resource.query({ view: "client", request: { sorting: [{ key: "score", dir: "asc" }] } }),
    ).rejects.toThrow('Sorting field "score" is not allowed for resource "people"');
    await expect(
      resource.query({
        view: "client",
        request: { filters: [{ type: "condition", key: "nickname", operator: "is", value: "x" }] },
      }),
    ).rejects.toThrow('Filter field "nickname" is not allowed for resource "people"');
    // Without the view, the same request is allowed.
    await resource.query({ request: { sorting: [{ key: "score", dir: "asc" }] } });
  });

  it("applies a rules object, and checks search and facets", async () => {
    const { resource } = capture({ views, query: { facets: { allowed: ["name", "nickname"] } } });
    await expect(
      resource.query({ view: "narrow", request: { search: { value: "x", fields: ["nickname"] } } }),
    ).rejects.toThrow('Search field "nickname" is not allowed for resource "people"');
    await expect(
      resource.query({ view: "narrow", request: { facets: [{ key: "nickname" }] } }),
    ).rejects.toThrow('Facet field "nickname" is not allowed for resource "people"');
  });

  it("searches the defaults access leaves when the request names no fields", async () => {
    const { resource, last } = capture({
      query: {
        search: { allowed: ["name", "nickname"] },
        access: () => ({ hidden: ["nickname"] }),
      },
    });
    // A validated request carries `fields: []`: it must not reach the hidden default.
    await resource.query({ request: { search: { value: "x", fields: [] } } });
    expect(last().search.fields).toEqual(["name"]);
    await expect(
      resource.query({ request: { search: { value: "x", fields: ["nickname"] } } }),
    ).rejects.toThrow('Search field "nickname" is not allowed for resource "people"');
  });

  it("intersects access(context) with the view, on every method", async () => {
    const { resource } = capture({
      views,
      query: {
        access: (context: { role?: string }) =>
          context.role === "admin" ? undefined : { sort: { disabled: ["name"] } },
      },
    });
    const sortByName = { sorting: [{ key: "name", dir: "asc" }] };
    await resource.query({ request: sortByName, context: { role: "admin" } });
    for (const call of [
      () => resource.query({ request: sortByName, context: {} }),
      () => resource.queryIds({ request: sortByName, context: {} }),
      () => resource.scanIds({ request: sortByName, context: {} }, async () => 0),
      () => resource.scan({ request: sortByName, context: {} }, async () => 0),
      () => resource.queryRows({ request: sortByName, context: {} }),
      () => resource.queryFacets({ request: sortByName, context: {}, facets: [{ key: "score" }] }),
    ]) {
      await expect(call()).rejects.toThrow(
        'Sorting field "name" is not allowed for resource "people"',
      );
    }
  });

  it("returns a view from access, and rejects an unknown one at request time", async () => {
    const { resource } = capture({
      views,
      query: {
        access: (context: { role?: string }) =>
          context.role === "ghost" ? { view: "missing" } : { view: "client" },
      },
    });
    await expect(
      resource.query({ request: { sorting: [{ key: "score", dir: "asc" }] }, context: {} }),
    ).rejects.toThrow('Sorting field "score" is not allowed');
    await expect(resource.query({ context: { role: "ghost" } })).rejects.toThrow(
      'Unknown view "missing" returned by query.access for resource "people"',
    );
  });

  it("prunes default search fields to the allowed ones", async () => {
    const { resource, last } = capture({
      views,
      query: { search: { defaults: ["name", "nickname"] } },
    });
    await resource.query({ view: "client", request: { search: "ada" } });
    expect(last().search).toEqual({ value: "ada", fields: ["name"] });
  });

  it("keeps the scope running against the full resource", async () => {
    const { resource, last } = capture({
      views,
      query: { scope: (f: any, ctx: any) => f.is("orgId", ctx.orgId) },
    });
    await resource.query({ view: "client", context: { orgId: "o1" } });
    expect(JSON.stringify(last().filters)).toContain('"orgId"');
  });

  it("lets a relation path stand for every field under it", async () => {
    const { resource } = capture({
      views,
      query: {
        access: (context: { role?: string }) =>
          context.role === "admin" ? undefined : { hidden: ["pets"] },
      },
    });
    const byPet = {
      filters: [{ type: "condition", key: "pets.label", operator: "is", value: "Rex" }],
    } as const;
    await resource.query({ request: byPet, context: { role: "admin" } });
    await expect(resource.query({ request: byPet, context: {} })).rejects.toThrow(
      'Filter field "pets.label" is not allowed for resource "people"',
    );
    await resource.query({ request: { sorting: [{ key: "name", dir: "asc" }] }, context: {} });
    expect(() =>
      capture({ views: { bad: { select: { id: true }, queryable: { hidden: ["pe"] } } } }),
    ).toThrow('Unknown field "pe" in view "bad" queryable.hidden');
  });

  it("throws a typed QueryFieldAccessError, and applies search and facet disabled lists", async () => {
    const { resource } = capture({
      views,
      query: {
        facets: { allowed: ["name", "nickname"] },
        access: () => ({ search: { disabled: ["nickname"] }, facets: { disabled: ["nickname"] } }),
      },
    });
    const error = await resource
      .query({ request: { search: { value: "x", fields: ["nickname"] } }, context: {} })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(QueryFieldAccessError);
    expect(error).toMatchObject({
      code: "E_QUERY_FIELD_NOT_ALLOWED",
      resource: "people",
      field: "nickname",
      use: "search",
    });
    await expect(
      resource.query({ request: { facets: [{ key: "nickname" }] }, context: {} }),
    ).rejects.toThrow('Facet field "nickname" is not allowed for resource "people"');
    await resource.query({
      request: { filters: [{ type: "condition", key: "nickname", operator: "is", value: "x" }] },
      context: {},
    });
  });

  it("rejects unknown fields in a static queryable at startup", () => {
    expect(() =>
      capture({ views: { bad: { select: { id: true }, queryable: { hidden: ["missing"] } } } }),
    ).toThrow('Unknown field "missing" in view "bad" queryable.hidden');
    expect(() =>
      capture({ views: { bad: { select: { id: true }, queryable: { from: "everything" } } } }),
    ).toThrow('View "bad" queryable.from must be "selected"');
  });

  it("applies the default query view's rules, and drops them for an explicit load", async () => {
    const { resource } = capture({ views, defaultView: { query: "client" } });
    const sortByScore = { sorting: [{ key: "score", dir: "asc" }] };
    await expect(resource.query({ request: sortByScore })).rejects.toThrow(
      'Sorting field "score" is not allowed',
    );
    await resource.query({ request: sortByScore, load: { pets: true } });
  });
});

describe("extendView", () => {
  it("keeps the base queryable unless the patch sets one", () => {
    const base = { select: { id: true }, queryable: "selected" } as const;
    expect(extendView(base, { select: { name: true } })).toEqual({
      select: { id: true, name: true },
      queryable: "selected",
    });
    expect(extendView(base, { queryable: { hidden: ["name"] } }).queryable).toEqual({
      hidden: ["name"],
    });
  });
});

describe("defineModel", () => {
  it("accepts the schema or { schema, db } and returns the definition", () => {
    const definition = { hidden: ["score"] } as const;
    expect(defineModel(schema, "people", definition)).toBe(definition);
    expect(defineModel({ schema, db: mockDb }, "people", definition)).toBe(definition);
    expect(() => defineModel(schema, "missing" as never, {} as never)).toThrow(
      'Unknown model "missing"',
    );
  });
});

describe("index check", () => {
  it("warns when caseSensitive names a non-text field", () => {
    const { resource } = capture({
      query: { filters: { caseSensitive: ["name", "score", "token", "doubled", "upperName"] } },
    });
    const findings = resource
      .checkIndexes()
      .filter((finding: any) => finding.rule === "case-sensitive-non-text");
    expect(findings).toHaveLength(1);
    expect(findings[0].level).toBe("warn");
    expect(findings[0].fields).toEqual(["score", "token", "doubled"]);
  });

  it("puts the configured nulls placement in the suggested index", () => {
    // A custom strategy replaces the sorts, so this resource has none.
    const resource = createQueryEngine({ db: mockDb, schema, relations })
      .withContext<{ orgId: string }>()
      .defineResource("people", {
        query: {
          scope: (f, ctx) => f.is("orgId", ctx.orgId),
          sort: { defaults: [{ key: "nickname", dir: "asc" }], nulls: { nickname: "first" } },
        },
      });
    const finding = resource
      .checkIndexes()
      .find((entry) => entry.rule === "default-sort-unindexed");
    expect(finding?.fix?.drizzle).toContain("t.nickname.asc().nullsFirst()");
    expect(finding?.fix?.sql).toContain("nickname nulls first, id)");
  });
});

describe("scanIds with strategy.query", () => {
  it("pages through strategy.query and extracts row ids when strategy.ids is omitted", async () => {
    const pages = [
      {
        rows: [
          { id: 10, name: "Ada" },
          { id: 20, name: "Grace" },
        ],
        pageInfo: {
          mode: "offset" as const,
          pageIndex: 1,
          pageSize: 2,
          hasNextPage: true,
          count: "exact" as const,
          rowCount: 3,
        },
      },
      {
        rows: [{ id: 30, name: "Linus" }],
        pageInfo: {
          mode: "offset" as const,
          pageIndex: 2,
          pageSize: 2,
          hasNextPage: false,
          count: "none" as const,
          rowCount: null,
        },
      },
    ];
    let calls = 0;
    const resource = createQueryEngine({ db: fakeDb, schema, relations }).defineResource("people", {
      strategy: {
        query: async () => pages[calls++] as any,
      },
    });
    const collected: Array<{ ids: unknown[]; totalRows?: number }> = [];
    await resource.scanIds({ batchSize: 2, count: "exact" }, async (batches) => {
      for await (const batch of batches) {
        collected.push(batch);
      }
    });
    expect(calls).toBe(2);
    expect(collected).toEqual([
      { ids: [10, 20], totalRows: 3 },
      { ids: [30], totalRows: 3 },
    ]);
  });
});
