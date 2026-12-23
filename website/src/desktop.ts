import { version as localVersion } from "../../package.json"

interface Release {
  tag: string
  assets: string[]
}

// Local previews work offline. Pages only links to complete desktop releases.
export function resolveDesktop(metadata?: string) {
  const releases: Release[] =
    metadata === undefined ?
      [{ tag: `v${localVersion}`, assets: [] }]
    : (JSON.parse(metadata) as Release[])

  for (const { tag, assets } of releases) {
    if (!/^v\d+\.\d+\.\d+$/.test(tag)) continue
    const version = tag.slice(1)
    const installers = [
      ["Windows", "x64 · .exe", `Copilot.API.Setup.${version}.exe`],
      ["macOS", "Apple Silicon · .dmg", `Copilot.API-${version}-arm64.dmg`],
      [
        "Linux",
        "x64 · .AppImage",
        `Copilot-API-${version}-linux-x86_64.AppImage`,
      ],
    ] as const
    if (
      metadata === undefined
      || installers.every(([, , file]) => assets.includes(file))
    ) {
      return { version, installers }
    }
  }
  throw new Error("No complete desktop release found")
}
