import { defineConfig } from "drizzle-kit";

// Drizzle generates schema migrations. Custom migrations cover functions,
// triggers, partitioning, storage settings and seed rows. Never hand-edit
// generated SQL. See docs/database-migrations.md for the workflow.
// PostGIS must already exist in the database; `conditions` is created in
// runMigrations() only when missing — drizzle-kit does not model
// `CREATE EXTENSION` and omits `CREATE SCHEMA` here.
export default defineConfig({
  schema: "./src/db/*schema.ts",
  out: "./drizzle",
  dialect: "postgresql",
});
