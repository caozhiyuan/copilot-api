import { defineConfig } from "tsdown"

export default defineConfig({
  entry: { cli: "src/cli.ts" },
  format: ["esm"],
  target: "es2022",
  platform: "node",
  clean: true,
  fixedExtension: false,
  nodeProtocol: false,
})
