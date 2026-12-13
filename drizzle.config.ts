import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/lib/db/schema.ts",
  out: "./drizzle",
  // Only read by db:migrate (and introspection); db:generate works without it.
  dbCredentials: { url: process.env.DATABASE_URL! },
});
