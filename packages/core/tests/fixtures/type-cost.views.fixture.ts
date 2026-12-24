// Compiled by type-cost.test.ts: the base fixture plus one resource with views, the shape whose
// view checking expanded every selectable column and relation of the table.
import { engine, orderRelations } from "./type-cost.base.fixture.js";

const summary = { id: true, name: true, status: true } as const;

export const ordersResource = engine.defineResource("orders", {
  relations: orderRelations,
  views: {
    list: {
      select: { ...summary, label: true, customer: { select: summary } },
      queryable: { from: "selected", include: ["customer.code"], exclude: ["status"] },
    },
    detail: {
      select: {
        ...summary,
        amount: true,
        customer: { select: { ...summary, files: { select: summary } } },
        lines: { select: { ...summary, product: { select: summary } } },
        payments: { select: summary },
        notes: { select: summary },
        tags: { select: summary },
        files: { select: summary },
      },
    },
    export: {
      select: { id: true, createdAt: true, lines: { select: { amount: true } } },
    },
  },
});
