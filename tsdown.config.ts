import { defineConfig } from "tsdown"

export default defineConfig({
  entry: {
    main: "src/main.ts",
    "usage-worker": "src/lib/token-usage/worker.ts",
  },

  inputOptions: { resolve: { conditionNames: ["copilot-api-single-node"] } },
  format: ["esm"],
  target: "es2022",
  platform: "node",
  loader: { ".svg": "text" },

  sourcemap: true,
  clean: true,
  fixedExtension: false,
  nodeProtocol: false,

  deps: {
    alwaysBundle: [/^@copilot-api\/cluster(?:\/|$)/],
  },

  env: {
    NODE_ENV: "production",
  },
})
