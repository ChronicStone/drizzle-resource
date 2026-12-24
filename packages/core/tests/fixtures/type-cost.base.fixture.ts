// The baseline type-cost.test.ts measures views against: wide tables, relations, models, and a
// resource without views.
import { defineRelations, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { boolean, integer, pgTable, text, timestamp } from "drizzle-orm/pg-core";

import { createQueryEngine, defineModel, virtual } from "../../index.js";

const wide = (name: string) =>
  pgTable(name, {
    id: integer().primaryKey(),
    orderId: integer(),
    parentId: integer(),
    name: text().notNull(),
    code: text(),
    status: text({ enum: ["draft", "active", "closed"] }),
    note: text(),
    secret: text(),
    amount: integer(),
    count: integer(),
    active: boolean(),
    createdAt: timestamp(),
    updatedAt: timestamp(),
    deletedAt: timestamp(),
  });

const orders = wide("orders");
const customers = wide("customers");
const products = wide("products");
const lines = wide("lines");
const payments = wide("payments");
const notes = wide("notes");
const tags = wide("tags");
const files = wide("files");
const schema = { orders, customers, products, lines, payments, notes, tags, files };

const relations = defineRelations(schema, (r) => ({
  orders: {
    customer: r.one.customers({ from: r.orders.parentId, to: r.customers.id }),
    lines: r.many.lines({ from: r.orders.id, to: r.lines.orderId }),
    payments: r.many.payments({ from: r.orders.id, to: r.payments.orderId }),
    notes: r.many.notes({ from: r.orders.id, to: r.notes.orderId }),
    tags: r.many.tags({ from: r.orders.id, to: r.tags.orderId }),
    files: r.many.files({ from: r.orders.id, to: r.files.orderId }),
  },
  lines: {
    order: r.one.orders({ from: r.lines.orderId, to: r.orders.id }),
    product: r.one.products({ from: r.lines.parentId, to: r.products.id }),
  },
  products: { lines: r.many.lines({ from: r.products.id, to: r.lines.parentId }) },
  customers: {
    orders: r.many.orders({ from: r.customers.id, to: r.orders.parentId }),
    files: r.many.files({ from: r.customers.id, to: r.files.parentId }),
  },
  payments: { order: r.one.orders({ from: r.payments.orderId, to: r.orders.id }) },
  notes: { order: r.one.orders({ from: r.notes.orderId, to: r.orders.id }) },
  tags: { order: r.one.orders({ from: r.tags.orderId, to: r.orders.id }) },
  files: { order: r.one.orders({ from: r.files.orderId, to: r.orders.id }) },
}));
const db = drizzle.mock({ relations });

const orderModel = defineModel({ schema, db }, "orders", {
  private: ["secret"],
  virtual: (table) => ({ label: virtual.text(sql`upper(${table.name})`) }),
});
const customerModel = defineModel({ schema, db }, "customers", { private: ["secret"] });

export const engine = createQueryEngine({
  db,
  schema,
  relations,
  models: { orders: orderModel, customers: customerModel },
});

export const orderRelations = {
  customer: { with: { files: true, orders: true } },
  lines: { with: { product: { with: { lines: true } } } },
  payments: true,
  notes: true,
  tags: true,
  files: true,
} as const;

export const plainOrders = engine.defineResource("orders", { relations: orderRelations });
