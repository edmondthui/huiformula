import path from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

const alias = { "@": path.resolve(import.meta.dirname, "src") };

export default defineConfig({
  test: {
    projects: [
      {
        resolve: { alias },
        test: {
          name: "node",
          environment: "node",
          // PGlite boot is slow when many DB test files run in parallel.
          testTimeout: 30_000,
          hookTimeout: 30_000,
          include: ["src/**/*.test.ts", "tests/**/*.test.ts"],
        },
      },
      {
        plugins: [react()],
        resolve: { alias },
        test: {
          name: "jsdom",
          environment: "jsdom",
          // Page tests boot PGlite too (billing page, payment success).
          testTimeout: 30_000,
          hookTimeout: 30_000,
          setupFiles: ["./tests/setup-dom.ts"],
          include: ["src/**/*.test.tsx", "tests/**/*.test.tsx"],
        },
      },
    ],
  },
});
