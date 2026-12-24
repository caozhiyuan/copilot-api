import { defineConfig } from "astro/config"
import tailwindcss from "@tailwindcss/vite"

const base = "/copilot-api/"

export default defineConfig({
  site: "https://caozhiyuan.github.io",
  base,
  redirects: {
    "/home": base,
    "/home/zh": `${base}zh/`,
  },
  trailingSlash: "always",
  devToolbar: { enabled: false },
  vite: { plugins: [tailwindcss()] },
})
