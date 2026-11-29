#!/usr/bin/env bun
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
export const defaultRepoRoot = path.resolve(scriptDir, "../../../..")

export function parseSocialPreviewArgs(argv, repoRoot = defaultRepoRoot) {
  const opts = {
    svg: path.join(repoRoot, "docs", "hero", "copilot-api-hero.svg"),
    out: path.join(
      os.tmpdir(),
      "copilot-api-promo",
      "copilot-api-social-preview.png",
    ),
    width: 1280,
    height: 640,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--svg" && argv[i + 1]) opts.svg = path.resolve(argv[++i])
    else if (arg === "--out" && argv[i + 1]) opts.out = path.resolve(argv[++i])
    else if (arg === "--width" && argv[i + 1]) opts.width = Number(argv[++i])
    else if (arg === "--height" && argv[i + 1]) opts.height = Number(argv[++i])
  }
  return opts
}

export function findElectronBinary(
  repoRoot = defaultRepoRoot,
  platform = process.platform,
  existsSync = fs.existsSync,
) {
  const distDir = path.join(
    repoRoot,
    "desktop",
    "node_modules",
    "electron",
    "dist",
  )
  const candidates =
    platform === "win32" ? [path.join(distDir, "electron.exe")]
    : platform === "darwin" ?
      [path.join(distDir, "Electron.app", "Contents", "MacOS", "Electron")]
    : [path.join(distDir, "electron")]

  const found = candidates.find((p) => existsSync(p))
  if (!found) {
    throw new Error(
      `Electron binary not found under ${distDir}. Run 'bun install' in desktop/ first.`,
    )
  }
  return found
}

export function buildSocialPreviewRunnerSource({
  svgPath,
  outPath,
  width,
  height,
  userDataDir,
}) {
  const svgHeight = Math.round(width * (760 / 1600))
  return `
const fs = require('node:fs')
const { app, BrowserWindow } = require('electron')

const svgPath = ${JSON.stringify(svgPath)}
const outPath = ${JSON.stringify(outPath)}
const WIDTH = ${width}
const HEIGHT = ${height}
const SVG_HEIGHT = ${svgHeight}

app.disableHardwareAcceleration()
app.commandLine.appendSwitch('force-device-scale-factor', '1')
app.setPath('userData', ${JSON.stringify(userDataDir)})

app.whenReady().then(async () => {
  const rawSvg = fs.readFileSync(svgPath, 'utf8')
  const staticSvg = rawSvg.replace(/animation:\\s*dash[^;]+;/g, 'animation: none;')
  const html = \`<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  html, body {
    width: \${WIDTH}px;
    height: \${HEIGHT}px;
    overflow: hidden;
    background: linear-gradient(135deg, #0d1117 0%, #101826 100%);
    display: flex;
    align-items: center;
    justify-content: center;
  }
  svg {
    width: \${WIDTH}px;
    height: \${SVG_HEIGHT}px;
    display: block;
  }
</style>
</head>
<body>\${staticSvg}</body>
</html>\`

  const win = new BrowserWindow({
    width: WIDTH,
    height: HEIGHT,
    useContentSize: true,
    show: false,
    frame: false,
    webPreferences: { offscreen: true, backgroundThrottling: false },
  })

  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html))
  await new Promise((r) => setTimeout(r, 600))
  const image = await win.webContents.capturePage({ x: 0, y: 0, width: WIDTH, height: HEIGHT })
  fs.writeFileSync(outPath, image.toPNG())
  const size = image.getSize()
  console.log(\`SAVED \${outPath} (\${size.width}x\${size.height})\`)
  win.destroy()
  app.quit()
})
`
}

export function runSocialPreview(argv = process.argv.slice(2), deps = {}) {
  const repoRoot = deps.repoRoot ?? defaultRepoRoot
  const runSpawn = deps.spawnSync ?? spawnSync
  const resolveElectron = deps.findElectronBinary ?? findElectronBinary
  const opts = parseSocialPreviewArgs(argv, repoRoot)

  if (!fs.existsSync(opts.svg)) {
    throw new Error(`SVG file not found: ${opts.svg}`)
  }

  fs.mkdirSync(path.dirname(opts.out), { recursive: true })
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-api-social-"))
  const runnerPath = path.join(tempDir, "render.cjs")
  const userDataDir = path.join(tempDir, "userdata")

  try {
    const runnerSource = buildSocialPreviewRunnerSource({
      svgPath: opts.svg,
      outPath: opts.out,
      width: opts.width,
      height: opts.height,
      userDataDir,
    })
    fs.writeFileSync(runnerPath, runnerSource, "utf8")
    const electronBin = resolveElectron(repoRoot)
    const res = runSpawn(electronBin, [runnerPath], {
      stdio: "inherit",
      env: { ...process.env, ELECTRON_ENABLE_LOGGING: "1" },
    })
    if (res.status !== 0) {
      throw new Error(`Electron social preview failed with code ${res.status}`)
    }
    return { out: opts.out, width: opts.width, height: opts.height }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

const isMain =
  process.argv[1]
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isMain) {
  runSocialPreview()
}
