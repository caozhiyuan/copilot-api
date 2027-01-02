import { defineConfig } from "vite"
import { remotePwaPlugin } from "./pwa-build"

export default defineConfig({
  root: "web",
  plugins: [remotePwaPlugin()],
  esbuild: { jsx: "automatic" },
  build: {
    outDir: "../dist/web",
    emptyOutDir: true,
  },
})
