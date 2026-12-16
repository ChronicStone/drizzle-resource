import { defineRelations, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import {
  boolean,
  char,
  integer,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { describe, expect, expectTypeOf, it } from "vite-plus/test";

import { createQueryEngine, defineModel, extendView, virtual } from "../index.js";
import type {
  AnyQueryResource,
  AnyResource,
  QueryFieldRulePath,
  QueryRequestInput,
  QueryScanIdsBatch,
} from "../index.js";

const mood = pgEnum("mood", ["happy", "sad"]);
const accounts = pgTable("accounts", {
  id: integer().primaryKey(),
  name: text().notNull(),
  email: varchar({ length: 255 }),
  code: char({ length: 4 }),
  kind: text({ enum: ["a", "b"] }),
  token: uuid(),
  score: integer(),
  active: boolean(),
  mood: mood(),
  createdAt: timestamp(),
  secret: text(),
});
const entries = pgTable("entries", {
  id: integer().primaryKey(),
  accountId: integer().notNull(),
  label: text().notNull(),
  amount: integer(),
});
const schema = { accounts, entries };
const relations = defineRelations(schema, (r) => ({
  accounts: { entries: r.many.entries({ from: r.accounts.id, to: r.entries.accountId }) },
  entries: {
    account: r.one.accounts({ from: r.entries.accountId, to: r.accounts.id, optional: false }),
  },
}));
const db = drizzle.mock({ relations });

const accountModel = defineModel({ schema, db }, "accounts", {
  private: ["secret"],
  virtual: (table, { db: database }) => {
    expectTypeOf(table).toEqualTypeOf<typeof accounts>();
    expectTypeOf(database).toEqualTypeOf<typeof db>();
    return {
      upperName: virtual.text(sql`upper(${table.name})`),
      doubled: virtual.number(sql`${table.score} * 2`),
    };
  },
});

const engine = createQueryEngine({
  db,
  schema,
  relations,
  models: { accounts: accountModel },
  defaults: { pagination: { pageSize: 50 }, sort: { nulls: "last" } },
}).withContext<{ role: "admin" | "client" }>();

const listView = { select: { id: true, name: true, upperName: true } } as const;

const resource = engine.defineResource("accounts", {
  relations: { entries: true },
  views: {
    list: listView,
    detail: extendView(listView, { select: { email: true, entries: { select: { label: true } } } }),
    client: { select: { name: true }, queryable: "selected" },
  },
  defaultView: { query: "list", findById: "detail" },
  query: {
    sort: { nulls: { createdAt: "first" } },
    filters: { caseSensitive: ["name", "email", "code", "kind", "upperName", "entries.label"] },
    access: (context) => (context.role === "admin" ? undefined : { view: "client" }),
  },
});

type Field = typeof resource.$infer.request extends QueryRequestInput<infer F> ? F : never;

describe("relation paths in field rules", () => {
  it("accepts a relation path and rejects an unknown one", () => {
    expectTypeOf<"entries">().toExtend<QueryFieldRulePath<Field>>();
    expectTypeOf<"entriez">().not.toExtend<QueryFieldRulePath<Field>>();
    engine.defineResource("accounts", {
      relations: { entries: true },
      query: { access: () => ({ hidden: ["entries"], sort: { disabled: ["entries.label"] } }) },
    });
    engine.defineResource("accounts", {
      relations: { entries: true },
      // @ts-expect-error unknown relation path
      query: { access: () => ({ hidden: ["entriez"] }) },
    });
  });
});

describe("typed requests", () => {
  it("types the request against the public field paths, virtuals in and private columns out", () => {
    expectTypeOf<"name">().toExtend<Field>();
    expectTypeOf<"upperName">().toExtend<Field>();
    expectTypeOf<"entries.label">().toExtend<Field>();
    expectTypeOf<"secret">().not.toExtend<Field>();
    expectTypeOf<"missing">().not.toExtend<Field>();
  });

  it("accepts a request built for a subset of the fields, and rejects an unknown field", () => {
    const subset: QueryRequestInput<"name" | "upperName"> = {
      filters: (f) => f.is("name", "Ada"),
      sorting: [{ key: "upperName", dir: "desc" }],
    };
    expectTypeOf(subset).toExtend<typeof resource.$infer.request>();
    void (() => resource.query({ request: subset }));
    const wrong: QueryRequestInput<"name" | "missing"> = {};
    // @ts-expect-error a field the resource does not have
    void (() => resource.query({ request: wrong }));
  });

  it("accepts partial requests, a string search and a filter function", () => {
    expectTypeOf<{}>().toExtend<typeof resource.$infer.request>();
    void (() => resource.query({}));
    void (() => resource.query({ request: { pagination: { pageSize: 100 } } }));
    void (() => resource.query({ request: { pagination: { cursor: "abc" } } }));
    void (() => resource.queryIds({}));
    void (() =>
      resource.query({
        request: {
          search: "ada",
          filters: (f) => f.and([f.is("name", "Ada"), f.contains("entries.label", "x")]),
          sorting: [{ key: "upperName", dir: "desc" }],
          facets: [{ key: "entries.label" }],
        },
      }));
    void (() => resource.query({ request: { search: { value: "ada", fields: ["upperName"] } } }));
  });

  it("rejects unknown and private fields at compile time", () => {
    expectTypeOf<{ sorting: [{ key: "missing"; dir: "asc" }] }>().not.toExtend<
      typeof resource.$infer.request
    >();
    void (() =>
      // @ts-expect-error unknown sort field
      resource.query({ request: { sorting: [{ key: "missing", dir: "asc" }] } }));
    // @ts-expect-error private filter field
    void (() => resource.queryIds({ request: { filters: (f) => f.is("secret", "x") } }));
    // @ts-expect-error unknown search field
    void (() => resource.query({ request: { search: { value: "x", fields: ["nope"] } } }));
    // @ts-expect-error unknown facet key
    void (() => resource.queryFacets({ facets: [{ key: "nope" }] }));
  });

  it("keeps plain QueryRequestInput usable for generic code", () => {
    const generic: QueryRequestInput = { sorting: [{ key: "anything", dir: "asc" }] };
    expectTypeOf(generic.sorting).toEqualTypeOf<
      { key: string; dir: "asc" | "desc" }[] | undefined
    >();
    const wide: QueryRequestInput<any> = generic;
    void (() => resource.query({ request: wide }));
  });
});

describe("default views", () => {
  it("infers the default view's row for query and findById", () => {
    expectTypeOf<typeof resource.$infer.query>().toEqualTypeOf<{
      id: number;
      name: string;
      upperName: string;
    }>();
    expectTypeOf<typeof resource.$infer.findById>().toEqualTypeOf<{
      id: number;
      name: string;
      upperName: string;
      email: string | null;
      entries: { label: string }[];
    }>();
    type QueryRow = Awaited<
      ReturnType<typeof resource.query<undefined, undefined>>
    >["rows"][number];
    expectTypeOf<QueryRow>().toEqualTypeOf<typeof resource.$infer.query>();
  });

  it("lets an explicit view or load override the default view", () => {
    type ClientRow = Awaited<ReturnType<typeof resource.query<"client">>>["rows"][number];
    expectTypeOf<ClientRow>().toEqualTypeOf<{ name: string }>();
    type Loaded = Awaited<
      ReturnType<typeof resource.query<undefined, { entries: true }>>
    >["rows"][number];
    expectTypeOf<Loaded>().toHaveProperty("entries");
    expectTypeOf<Loaded>().not.toHaveProperty("upperName");
  });

  it("rejects an unknown default view or access view", () => {
    expectTypeOf(resource.defaultViews).toEqualTypeOf<
      { query?: string; findById?: string } | undefined
    >();
    void (() =>
      engine.defineResource("accounts", {
        views: { list: listView },
        // @ts-expect-error unknown default view
        defaultView: "missing",
      }));
    void (() =>
      engine.defineResource("accounts", {
        views: { list: listView },
        // @ts-expect-error unknown view returned by access
        query: { access: () => ({ view: "missing" }) },
      }));
  });
});

describe("extendView", () => {
  it("merges selects deeply, drops false keys and needs no as const", () => {
    const base = extendView(
      { select: { id: true, name: true, entries: { select: { label: true } } } },
      {},
    );
    const merged = extendView(base, {
      select: { name: false, email: true, entries: { select: { amount: true } } },
      queryable: "selected",
    });
    expectTypeOf(merged).toEqualTypeOf<{
      select: { id: true; email: true; entries: { select: { label: true; amount: true } } };
      queryable: "selected";
    }>();
    expect(merged).toEqual({
      select: { id: true, email: true, entries: { select: { label: true, amount: true } } },
      queryable: "selected",
    });
    const replaced = extendView(merged, { select: { entries: true } });
    expectTypeOf(replaced.select.entries).toEqualTypeOf<true>();
  });
});

describe("caseSensitive", () => {
  it("accepts only text columns and text virtuals", () => {
    const define = engine.defineResource;
    expect(
      define("accounts", { query: { filters: { caseSensitive: ["name", "upperName"] } } })
        .queryConfig.filters.caseSensitive,
    ).toEqual(new Set(["name", "upperName"]));
    void (() =>
      // @ts-expect-error uuid is not text
      define("accounts", { query: { filters: { caseSensitive: ["token"] } } }));
    void (() =>
      // @ts-expect-error integer is not text
      define("accounts", { query: { filters: { caseSensitive: ["score"] } } }));
    void (() =>
      // @ts-expect-error boolean is not text
      define("accounts", { query: { filters: { caseSensitive: ["active"] } } }));
    void (() =>
      // @ts-expect-error timestamp is not text
      define("accounts", { query: { filters: { caseSensitive: ["createdAt"] } } }));
    void (() =>
      // @ts-expect-error a number virtual is not text
      define("accounts", { query: { filters: { caseSensitive: ["doubled"] } } }));
  });
});

describe("helpers", () => {
  it("accepts every engine resource as AnyResource, and a strategy's resource as AnyQueryResource", () => {
    const anyResource: AnyResource = resource;
    const plain = createQueryEngine({ db, schema, relations }).defineResource("entries", {
      strategy: {
        ids: async ({ resource: own, utils, request }) => {
          const anyQueryResource: AnyQueryResource = own;
          void anyQueryResource;
          return utils.executeIdsQuery({ request });
        },
      },
    });
    const plainAny: AnyResource = plain;
    const withContext: AnyResource<{ role: "admin" | "client" }> = resource;
    expect([anyResource, plainAny, withContext]).toHaveLength(3);
  });

  it("types scanIds batches with the resource's id", () => {
    void (() =>
      resource.scanIds({ request: { search: "a" } }, async (batches) => {
        for await (const batch of batches) {
          expectTypeOf(batch).toEqualTypeOf<QueryScanIdsBatch<number>>();
        }
        return 1;
      }));
  });

  it("returns the definition from defineModel and rejects unknown tables and fields", () => {
    expectTypeOf(accountModel.private).toEqualTypeOf<readonly ["secret"]>();
    const bySchema = defineModel(schema, "entries", { hidden: ["amount"] });
    expect(bySchema).toEqual({ hidden: ["amount"] });
    // @ts-expect-error unknown table
    expect(() => defineModel(schema, "missing", {})).toThrow('Unknown model "missing"');
    // @ts-expect-error unknown column
    void defineModel(schema, "entries", { hidden: ["nope"] });
  });
});
