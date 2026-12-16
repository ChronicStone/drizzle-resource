import vine from "@vinejs/vine";
import { defineRelations, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { pgTable, text, uuid } from "drizzle-orm/pg-core";
import { describe, expect, expectTypeOf, it } from "vite-plus/test";
import { createQueryEngine, virtual } from "../../core/index.js";
import type { AnyResource, QueryRequestInput } from "../../core/index.js";

import { requestSchema } from "../index.js";
import type {
  QueryRequestSchemaField,
  QueryRequestVineInput,
  QueryRequestVineOutput,
  QueryRequestVineSchema,
  QueryRequestVineSchemaOutput,
} from "../index.js";

const customers = pgTable("customers", {
  id: uuid().primaryKey(),
  name: text().notNull(),
});
const orders = pgTable("orders", {
  id: uuid().primaryKey(),
  customerId: uuid().notNull(),
  reference: text().notNull(),
  secret: text(),
});
const schema = { customers, orders };
const relations = defineRelations(schema, (r) => ({
  customers: { orders: r.many.orders({ from: r.customers.id, to: r.orders.customerId }) },
  orders: {
    customer: r.one.customers({ from: r.orders.customerId, to: r.customers.id, optional: false }),
  },
}));
const db = drizzle.mock({ relations });
const engine = createQueryEngine({
  db,
  schema,
  relations,
  defaults: { pagination: { pageSize: 10, modes: ["offset", "cursor"] } },
  models: {
    orders: {
      private: ["secret"],
      virtual: {
        upperReference: virtual.text((order: typeof orders) => sql`upper(${order.reference})`),
      },
    },
  },
});
const resource = engine.defineResource("orders", {
  relations: { customer: true },
  views: { list: { select: { reference: true, upperReference: true } } },
  defaultView: "list",
  query: { search: { allowed: ["reference"] } },
});

type OrderField =
  | "id"
  | "customerId"
  | "reference"
  | "upperReference"
  | "customer.id"
  | "customer.name";

const id = "11111111-1111-4111-8111-111111111111";

describe("requestSchema typed against the resource fields", () => {
  it("validates to a request that passes straight to every query method", async () => {
    const schemaForResource = requestSchema(resource);
    const request = await vine.compile(schemaForResource).validate({
      sorting: [{ key: "upperReference", dir: "desc" }],
      filters: [{ type: "condition", key: "customer.name", operator: "contains", value: "Ada" }],
    });

    expectTypeOf<QueryRequestSchemaField<typeof resource>>().toEqualTypeOf<OrderField>();
    expectTypeOf(request).toEqualTypeOf<QueryRequestVineOutput<OrderField>>();
    expectTypeOf<QueryRequestVineSchemaOutput<typeof schemaForResource>>().toEqualTypeOf<
      QueryRequestVineOutput<OrderField>
    >();
    expectTypeOf<(typeof request.sorting)[number]["key"]>().toEqualTypeOf<OrderField>();
    expectTypeOf(request.search.fields).toEqualTypeOf<OrderField[]>();
    expectTypeOf(request.pagination.pageSize).toEqualTypeOf<number>();
    expectTypeOf(request).toExtend<typeof resource.$infer.request>();
    expectTypeOf<{ sorting: [{ key: "secret"; dir: "asc" }] }>().not.toExtend<
      QueryRequestVineInput<OrderField>
    >();
    expectTypeOf<{ search: string }>().toExtend<QueryRequestVineInput<OrderField>>();
    // A generic client sends string keys: the input widens, the output stays typed.
    const loose: QueryRequestVineSchema<OrderField, string> = requestSchema(resource);
    expectTypeOf<QueryRequestVineSchemaOutput<typeof loose>>().toEqualTypeOf<
      QueryRequestVineOutput<OrderField>
    >();
    expectTypeOf<{ sorting: [{ key: string; dir: "asc" }] }>().toExtend<
      QueryRequestVineInput<string>
    >();
    expectTypeOf<{ search: { value: string } }>().toExtend<QueryRequestVineInput<OrderField>>();

    // Type-level only: every request-taking method accepts the validated request without a cast.
    const typecheckOnly = () => {
      void resource.query({ request });
      void resource.queryIds({ request });
      void resource.idsQuery({ request });
      void resource.queryRows({ request, ids: [id] });
      void resource.queryFacets({ request, facets: [{ key: "reference" }] });
      void resource.explain({ request });
      void resource.scan({ request }, async () => undefined);
      void resource.scanIds({ request }, async () => undefined);
    };
    expect(typecheckOnly).toBeTypeOf("function");

    expect(request.sorting).toEqual([{ key: "upperReference", dir: "desc" }]);
  });

  it("does not accept a request typed with plain string fields", () => {
    const loose = {} as QueryRequestVineOutput;
    const typecheckOnly = () => {
      // @ts-expect-error string field paths do not narrow to the resource's fields
      void resource.query({ request: loose });
    };
    expect(typecheckOnly).toBeTypeOf("function");
  });

  it("degrades to string fields for untyped resources", async () => {
    expectTypeOf<QueryRequestSchemaField<any>>().toEqualTypeOf<string>();
    expectTypeOf<QueryRequestSchemaField<AnyResource>>().toEqualTypeOf<string>();
    expectTypeOf<QueryRequestSchemaField<{ key: "orders" }>>().toEqualTypeOf<string>();
    expectTypeOf<
      QueryRequestSchemaField<{ $infer: { request: QueryRequestInput } }>
    >().toEqualTypeOf<string>();

    const anyResource = resource as AnyResource;
    const request = await vine.compile(requestSchema(anyResource)).validate({});
    expectTypeOf(request).toEqualTypeOf<QueryRequestVineOutput<string>>();
    const typecheckOnly = () => void anyResource.query({ request });
    expect(typecheckOnly).toBeTypeOf("function");
  });

  it("fills omitted pagination from engine defaults, then resource defaults", async () => {
    expect((await vine.compile(requestSchema(resource)).validate({})).pagination).toEqual({
      mode: "offset",
      pageIndex: 1,
      pageSize: 10,
      count: "exact",
    });
    const cursorFirst = engine.defineResource("orders", {
      query: { defaults: { pagination: { mode: "cursor", pageSize: 30 } } },
    });
    expect((await vine.compile(requestSchema(cursorFirst)).validate({})).pagination).toEqual({
      mode: "cursor",
      cursor: null,
      pageSize: 30,
      count: "none",
    });
  });
});

const parseRequest = (target: any, input: unknown) =>
  vine.compile(requestSchema(target)).validate(input) as Promise<
    QueryRequestVineOutput<OrderField>
  >;
const accepts = (target: any, input: unknown) =>
  vine
    .compile(requestSchema(target))
    .validate(input)
    .then(
      () => true,
      () => false,
    );
describe("requestSchema pagination and search follow the engine's request normalization", () => {
  // Both modes allowed, cursor by default.
  const cursorFirst = engine.defineResource("orders", {
    query: { defaults: { pagination: { mode: "cursor", pageSize: 30 } } },
  });
  // Only cursor allowed.
  const cursorOnly = engine.defineResource("orders", {
    query: {
      pagination: { modes: ["cursor"] },
      defaults: { pagination: { mode: "cursor", pageSize: 30 } },
    },
  });

  it("reads a partial pagination without a mode as the default mode", async () => {
    for (const target of [cursorFirst, cursorOnly]) {
      expect((await parseRequest(target, { pagination: { pageSize: 10 } })).pagination).toEqual({
        mode: "cursor",
        cursor: null,
        pageSize: 10,
        count: "none",
      });
    }
    expect((await parseRequest(resource, { pagination: { pageSize: 5 } })).pagination).toEqual({
      mode: "offset",
      pageIndex: 1,
      pageSize: 5,
      count: "exact",
    });
  });

  it("infers cursor mode from a cursor key", async () => {
    expect((await parseRequest(resource, { pagination: { cursor: "tok" } })).pagination).toEqual({
      mode: "cursor",
      cursor: "tok",
      pageSize: 10,
      count: "none",
    });
    expect(
      (await parseRequest(resource, { pagination: { cursor: "abc", pageSize: 10 } })).pagination,
    ).toEqual({ mode: "cursor", cursor: "abc", pageSize: 10, count: "none" });
    expect((await parseRequest(cursorOnly, { pagination: { cursor: "tok" } })).pagination).toEqual({
      mode: "cursor",
      cursor: "tok",
      pageSize: 30,
      count: "none",
    });
  });

  it("infers offset mode from a pageIndex key, whatever the default mode", async () => {
    expect((await parseRequest(cursorFirst, { pagination: { pageIndex: 2 } })).pagination).toEqual({
      mode: "offset",
      pageIndex: 2,
      pageSize: 30,
      count: "exact",
    });
    expect(await accepts(cursorOnly, { pagination: { pageIndex: 2 } })).toBe(false);
  });

  it("keeps an explicit mode and rejects keys that do not belong to it", async () => {
    expect(
      (await parseRequest(cursorFirst, { pagination: { mode: "offset" } })).pagination.mode,
    ).toBe("offset");
    expect(await accepts(resource, { pagination: { mode: "offset", cursor: "tok" } })).toBe(false);
    expect(await accepts(resource, { pagination: { mode: "cursor", pageIndex: 2 } })).toBe(false);
    expect(await accepts(cursorOnly, { pagination: { mode: "offset" } })).toBe(false);
  });

  it("rejects a cursor mixed with a pageIndex when no mode is given", async () => {
    expect(await accepts(resource, { pagination: { cursor: "tok", pageIndex: 2 } })).toBe(false);
    expect(await accepts(cursorFirst, { pagination: { cursor: "tok", pageIndex: 2 } })).toBe(false);
  });

  it("still enforces strict keys and limits on inferred pagination", async () => {
    expect(await accepts(resource, { pagination: { pageSize: 10, extra: 1 } })).toBe(false);
    expect(await accepts(resource, { pagination: { cursor: "tok", extra: 1 } })).toBe(false);
    expect(await accepts(resource, { pagination: { pageSize: 1000 } })).toBe(false);
    expect(await accepts(resource, { pagination: { cursor: "x".repeat(5000) } })).toBe(false);
  });

  it("accepts a bare string search and leaves the fields to the engine", async () => {
    // The engine fills the defaults the caller's `query.access` leaves; the schema can't know them.
    const fields: string[] = [];
    const parsed = await parseRequest(resource, { search: "ada" });
    expect(parsed.search).toEqual({ value: "ada", fields });
    expect((await parseRequest(resource, { search: { value: "ada" } })).search).toEqual({
      value: "ada",
      fields,
    });
    expect(
      (await parseRequest(resource, { search: { value: "ada", fields: ["reference"] } })).search,
    ).toEqual({ value: "ada", fields: ["reference"] });
    expect(await accepts(resource, { search: 5 })).toBe(false);
  });
});
