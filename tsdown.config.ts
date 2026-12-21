import { defineConfig } from "tsdown"

export default defineConfig({
  entry: {
    main: "src/main.ts",
    "usage-worker": "src/lib/token-usage/worker.ts",
  },

  define: { __COPILOT_API_SINGLE_NODE__: "true" },
  format: ["esm"],
  target: "es2022",
  platform: "node",

  sourcemap: true,
  clean: true,
  fixedExtension: false,
  nodeProtocol: false,

  // Ship the private adapter and its drivers in the public CLI and usage worker.
  deps: {
    alwaysBundle: [/^@copilot-api\/cluster(?:\/|$)/, "ioredis", "postgres"],
  },

  env: {
    NODE_ENV: "production",
  },
})
