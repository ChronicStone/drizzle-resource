import { defineRelations, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { pgTable, text, uuid } from "drizzle-orm/pg-core";
import { describe, expect, expectTypeOf, it } from "vite-plus/test";
import * as v from "valibot";
import { createQueryEngine, virtual } from "../../core/index.js";
import type { AnyResource, QueryRequestInput } from "../../core/index.js";

import { requestSchema, responseSchema } from "../index.js";
import type { QueryRequestSchemaField, QueryRequestSchemaOutput } from "../index.js";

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
  views: {
    list: { select: { reference: true, upperReference: true } },
    withCustomer: { select: { reference: true, customer: { select: { name: true } } } },
  },
  defaultView: { query: "list" },
  hydration: { profiles: { detail: { customer: true } } },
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
const pageInfo = {
  mode: "offset",
  pageIndex: 1,
  pageSize: 25,
  hasNextPage: false,
  count: "exact",
  rowCount: 1,
} as const;

describe("requestSchema typed against the resource fields", () => {
  it("parses to a request that passes straight to every query method", () => {
    const request = v.parse(requestSchema(resource), {
      sorting: [{ key: "upperReference", dir: "desc" }],
      filters: [{ type: "condition", key: "customer.name", operator: "contains", value: "Ada" }],
    });

    expectTypeOf<QueryRequestSchemaField<typeof resource>>().toEqualTypeOf<OrderField>();
    expectTypeOf(request).toEqualTypeOf<QueryRequestSchemaOutput<OrderField>>();
    expectTypeOf<(typeof request.sorting)[number]["key"]>().toEqualTypeOf<OrderField>();
    expectTypeOf(request.search.fields).toEqualTypeOf<OrderField[]>();
    expectTypeOf(request.pagination.pageSize).toEqualTypeOf<number>();
    expectTypeOf(request).toExtend<typeof resource.$infer.request>();

    // Type-level only: every request-taking method accepts the parsed request without a cast.
    const typecheckOnly = () => {
      void resource.query({ request });
      void resource.query({ request, view: "withCustomer" });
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
    const loose = {} as QueryRequestSchemaOutput;
    const typecheckOnly = () => {
      // @ts-expect-error string field paths do not narrow to the resource's fields
      void resource.query({ request: loose });
    };
    expect(typecheckOnly).toBeTypeOf("function");
  });

  it("degrades to string fields for untyped resources", () => {
    expectTypeOf<QueryRequestSchemaField<any>>().toEqualTypeOf<string>();
    expectTypeOf<QueryRequestSchemaField<AnyResource>>().toEqualTypeOf<string>();
    expectTypeOf<QueryRequestSchemaField<{ key: "orders" }>>().toEqualTypeOf<string>();
    expectTypeOf<
      QueryRequestSchemaField<{ $infer: { request: QueryRequestInput } }>
    >().toEqualTypeOf<string>();

    const anyResource = resource as AnyResource;
    const request = v.parse(requestSchema(anyResource), {});
    expectTypeOf(request).toEqualTypeOf<QueryRequestSchemaOutput<string>>();
    const typecheckOnly = () => void anyResource.query({ request });
    expect(typecheckOnly).toBeTypeOf("function");
  });

  it("fills omitted pagination from engine defaults, then resource defaults", () => {
    expect(v.parse(requestSchema(resource), {}).pagination).toEqual({
      mode: "offset",
      pageIndex: 1,
      pageSize: 10,
      count: "exact",
    });
    const cursorFirst = engine.defineResource("orders", {
      query: { defaults: { pagination: { mode: "cursor", pageSize: 30 } } },
    });
    expect(v.parse(requestSchema(cursorFirst), {}).pagination).toEqual({
      mode: "cursor",
      cursor: null,
      pageSize: 30,
      count: "none",
    });
  });
});

describe("responseSchema with a default view", () => {
  it("validates rows against the default query view", () => {
    const response = responseSchema(resource);
    type Row = v.InferOutput<typeof response>["rows"][number];
    expectTypeOf<Row>().toEqualTypeOf<typeof resource.$infer.query>();
    expectTypeOf<Row>().toEqualTypeOf<{ reference: string; upperReference: string }>();

    const row = { reference: "ord-1", upperReference: "ORD-1" };
    expect(v.parse(response, { rows: [row], pageInfo }).rows).toEqual([row]);
    // Columns outside the view are not part of the row: stripped, as for any view.
    expect(v.parse(response, { rows: [{ ...row, id, customerId: id }], pageInfo }).rows).toEqual([
      row,
    ]);
    // A full table row does not satisfy the view: it lacks the selected virtual.
    expect(
      v.safeParse(response, { rows: [{ id, customerId: id, reference: "ord-1" }], pageInfo })
        .success,
    ).toBe(false);
  });

  it("keeps the default view when only an override is passed", () => {
    const transformed = responseSchema(resource, {
      columns: {
        reference: (field) =>
          v.pipe(
            field,
            v.transform((value) => value.length),
          ),
      },
    });
    type Row = v.InferOutput<typeof transformed>["rows"][number];
    expectTypeOf<Row["reference"]>().toEqualTypeOf<number>();
    expectTypeOf<Row["upperReference"]>().toEqualTypeOf<string>();
    expectTypeOf<Row>().not.toHaveProperty("customerId");
    expect(
      v.parse(transformed, { rows: [{ reference: "ord", upperReference: "ORD" }], pageInfo }).rows,
    ).toEqual([{ reference: 3, upperReference: "ORD" }]);
    expect(v.safeParse(transformed, { rows: [{ reference: "ord" }], pageInfo }).success).toBe(
      false,
    );
  });

  it("uses an explicit view instead of the default one", () => {
    const response = responseSchema(resource, { view: "withCustomer" });
    const row = { reference: "ord-1", customer: { name: "Ada" } };
    expect(v.parse(response, { rows: [row], pageInfo }).rows).toEqual([row]);
    expect(v.safeParse(response, { rows: [{ reference: "ord-1" }], pageInfo }).success).toBe(false);
  });

  it("drops the default view when a load is passed", () => {
    const response = responseSchema(resource, { load: "detail" });
    type Row = v.InferOutput<typeof response>["rows"][number];
    expectTypeOf<Row>().toEqualTypeOf<typeof resource.$infer.profiles.detail>();
    expectTypeOf<Row>().toHaveProperty("customer");
    expectTypeOf<Row>().not.toHaveProperty("upperReference");

    const row = { id, customerId: id, reference: "ord-1", customer: { id, name: "Ada" } };
    expect(v.parse(response, { rows: [row], pageInfo }).rows).toEqual([row]);
    expect(
      v.safeParse(response, { rows: [{ reference: "ord-1", upperReference: "ORD-1" }], pageInfo })
        .success,
    ).toBe(false);
  });
});
