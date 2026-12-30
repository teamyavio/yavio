import { join } from "node:path";
import { createDb } from "@yavio/db/client";
import { migrate } from "drizzle-orm/postgres-js/migrator";

/** Migrates the test database once, before the test files run side by side. */
export default async function setup() {
  const url = process.env.DATABASE_URL;
  if (!url) return;
  const db = createDb(url);
  await migrate(db, {
    migrationsFolder: join(import.meta.dirname, "..", "..", "db", "drizzle"),
  });
  await db.$client.end();
}
