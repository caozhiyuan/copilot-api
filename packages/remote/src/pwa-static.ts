export const pwaIcons = {
  "/icons/ca-180-v1.png": "image/png",
  "/icons/ca-192-v1.png": "image/png",
  "/icons/ca-512-v1.png": "image/png",
} as const

export function versionedAssetType(path: string) {
  if (!/^\/assets\/[\w-]+-[\w-]{8}\.(?:js|css)$/.test(path)) return
  return path.endsWith(".js") ? "text/javascript" : "text/css"
}
