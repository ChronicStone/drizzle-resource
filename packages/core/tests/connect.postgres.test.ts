import { randomUUID } from "node:crypto";
import { defineRelations, desc, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { integer, pgSchema, text } from "drizzle-orm/pg-core";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { combineObservers, createQueryEngine, virtual } from "../index.js";
import type { QueryEvent, QueryRequestInput } from "../index.js";

const connectionString = process.env.TEST_DATABASE_URL;
const namespace = pgSchema(`connect_${randomUUID().replaceAll("-", "")}`);
const accounts = namespace.table("accounts", {
  id: integer().primaryKey(),
  name: text().notNull(),
});
const notes = namespace.table("notes", {
  id: integer().primaryKey(),
  accountId: integer().notNull(),
  body: text().notNull(),
});
const schema = { accounts, notes };
const relations = defineRelations(schema, (r) => ({
  accounts: { notes: r.many.notes({ from: r.accounts.id, to: r.notes.accountId }) },
}));

// Defined before any connection exists: the mock gives the engine its types and builds SQL.
const engine = createQueryEngine({
  db: drizzle.mock({ relations }),
  schema,
  relations,
  models: {
    accounts: {
      virtual: (account, { db }) => ({
        upperName: virtual.text(sql`upper(${account.name})`),
        lastNote: virtual.scalar(
          db
            .select({ value: notes.body })
            .from(notes)
            .where(eq(notes.accountId, account.id))
            .orderBy(desc(notes.id))
            .limit(1),
        ),
      }),
    },
  },
}).withContext<{ minId: number }>();
const resource = engine.defineResource("accounts", {
  views: { list: { select: { id: true, name: true, upperName: true, lastNote: true } } },
  query: {
    pagination: { maxCount: "exact" },
    scope: (filters, context) => filters.gte("id", context.minId),
    search: { allowed: ["name", "upperName"] },
  },
});

describe.skipIf(!connectionString)("engine.connect", () => {
  const pool = new Pool({ connectionString });
  const db = drizzle({ client: pool, relations });

  beforeAll(async () => {
    await db.execute(sql`create schema ${sql.identifier(namespace.schemaName)}`);
    await db.execute(sql`create table ${accounts} (id integer primary key, name text not null)`);
    await db.execute(
      sql`create table ${notes} (id integer primary key, "accountId" integer not null, body text not null)`,
    );
    await db.execute(sql`insert into ${accounts} values (1, 'ada'), (2, 'grace'), (3, 'linus')`);
    await db.execute(sql`insert into ${notes} values (1, 2, 'first'), (2, 2, 'second')`);
  });

  afterAll(async () => {
    await db.execute(sql`drop schema if exists ${sql.identifier(namespace.schemaName)} cascade`);
    await pool.end();
  });

  const request: QueryRequestInput<any> = {
    pagination: { mode: "offset", pageIndex: 1, pageSize: 10, count: "exact" },
    filters: [],
    search: { value: "", fields: [] },
    sorting: [{ key: "id", dir: "asc" }],
  };

  it("says what to do when a query or an explain runs before the connection", async () => {
    await expect(resource.query({ request, context: { minId: 2 } })).rejects.toThrow(
      "call engine.connect(db)",
    );
    await expect(resource.explain({ request, context: { minId: 2 } })).rejects.toThrow(
      "call engine.connect(db)",
    );
  });

  it("runs on the connected database, virtual fields included, and calls both onQuery hooks", async () => {
    const seen: QueryEvent[] = [];
    engine.connect(db, {
      onQuery: (event) => {
        seen.push(event);
      },
    });
    const result = await resource.query({ request, view: "list", context: { minId: 2 } });
    expect(result.rows.map((row) => [row.id, row.upperName, row.lastNote])).toEqual([
      [2, "GRACE", "second"],
      [3, "LINUS", null],
    ]);
    expect(result.pageInfo).toMatchObject({ count: "exact", rowCount: 2 });
    expect(seen.map((event) => event.stage)).toContain("ids");
    // A db passed to one call still wins, and a search through a virtual field works.
    await db.transaction(async (tx) => {
      const found = await resource.query({
        db: tx,
        request: { ...request, search: { value: "LIN", fields: ["upperName"] } },
        context: { minId: 1 },
      });
      expect(found.rows.map((row) => row.id)).toEqual([3]);
    });
  });

  it("replaces the onQuery hook of an earlier connect", async () => {
    const first: string[] = [];
    const second: string[] = [];
    engine.connect(db, { onQuery: (event) => void first.push(event.stage) });
    await resource.query({ request, context: { minId: 1 } });
    engine.connect(db, { onQuery: (event) => void second.push(event.stage) });
    first.length = 0;
    await resource.query({ request, context: { minId: 1 } });
    expect(first).toEqual([]);
    expect(second).toContain("ids");
    engine.connect(db);
    second.length = 0;
    await resource.query({ request, context: { minId: 1 } });
    expect(second).toEqual([]);
  });

  it("keeps every hook running when one throws or rejects", async () => {
    const seen: string[] = [];
    let unhandled = 0;
    const count = () => void (unhandled += 1);
    process.on("unhandledRejection", count);
    try {
      engine.connect(db, {
        onQuery: combineObservers([
          () => {
            throw new Error("sync");
          },
          () => Promise.reject(new Error("async")),
          (event) => void seen.push(event.stage),
        ]),
      });
      const result = await resource.query({ request, context: { minId: 1 } });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(result.rows).toHaveLength(3);
      expect(seen).toContain("ids");
      expect(unhandled).toBe(0);
    } finally {
      process.off("unhandledRejection", count);
      engine.connect(db);
    }
  });
});
