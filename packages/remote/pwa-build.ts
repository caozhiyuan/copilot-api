import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { transformWithEsbuild, type Plugin } from "vite"
import { pwaIcons, versionedAssetType } from "./src/pwa-static"

export async function renderPwaWorker(
  files: string[],
  source: string,
  iconContents: Uint8Array[],
) {
  const assets: Record<string, string> = { ...pwaIcons }
  for (const name of files.sort()) {
    const path = "/" + name
    const mime = versionedAssetType(path)
    if (mime) assets[path] = mime
  }
  const hash = createHash("sha256")
    .update(source)
    .update(JSON.stringify(assets))
  for (const contents of iconContents) hash.update(contents)
  const version = hash.digest("hex").slice(0, 16)
  const worker = await transformWithEsbuild(
    source
      + `\ninstallStaticWorker(self, ${JSON.stringify(assets)}, ${JSON.stringify(version)})`,
    "pwa-worker.ts",
    { loader: "ts", format: "iife", target: "es2020", minify: true },
  )
  return worker.code
}

export function remotePwaPlugin(): Plugin {
  return {
    name: "remote-pwa",
    enforce: "post",
    async generateBundle(_options, bundle) {
      const source = await readFile(
        new URL("./web/src/pwa-worker.ts", import.meta.url),
        "utf8",
      )
      const icons = await Promise.all(
        Object.keys(pwaIcons).map((path) =>
          readFile(new URL("./web/public" + path, import.meta.url)),
        ),
      )
      this.emitFile({
        type: "asset",
        fileName: "sw.js",
        source: await renderPwaWorker(Object.keys(bundle), source, icons),
      })
    },
  }
}
