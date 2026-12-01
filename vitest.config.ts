import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 20_000,
    // Each file starts its own MongoDB replica set; a few at a time keeps this machine from timing out.
    maxWorkers: 4,
    // The first run downloads a MongoDB binary.
    hookTimeout: 180_000,
  },
});
