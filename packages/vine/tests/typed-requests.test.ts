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
