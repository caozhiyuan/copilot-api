export function platformFor(agent: string) {
  if (/Android|iPhone|iPad|Mobile/i.test(agent)) return
  if (/Windows/i.test(agent)) return "Windows"
  if (/Macintosh/i.test(agent)) return "macOS"
  if (/Linux/i.test(agent)) return "Linux"
}

export function setupHome(doc: Document, browser: Navigator) {
  const screenshots = Array.from(
    doc.querySelectorAll<HTMLImageElement>(".gallery img"),
  )
  for (const image of screenshots) {
    if (!image.complete) image.classList.add("loading")
    const reveal = () => {
      image.classList.remove("loading")
      if (image !== screenshots[0]) return
      for (const other of screenshots.slice(1)) other.loading = "eager"
    }
    // A failed decode should still expose the alt text and original link.
    void image.decode().then(reveal, reveal)
  }

  const platform = platformFor(browser.userAgent)
  const installer = doc.querySelector<HTMLAnchorElement>(
    `[data-os="${platform}"]`,
  )
  const download = doc.querySelector<HTMLAnchorElement>("#download")
  if (installer && download) {
    download.href = installer.href
    download.querySelector("span")!.textContent =
      doc.documentElement.lang === "en" ?
        `Download for ${platform}`
      : `下载 ${platform} 版`
  }

  doc.querySelector("#theme")!.addEventListener("click", () => {
    doc.documentElement.classList.toggle("light")
  })

  const demo = doc.querySelector<HTMLVideoElement>("#remote-demo")!
  doc.querySelector('a[href="#remote-demo"]')!.addEventListener("click", () => {
    // Keep the native controls available if the browser blocks playback.
    void demo.play().catch(() => demo.focus())
  })

  const menus = doc.querySelectorAll<HTMLDetailsElement>(
    "header details, .split details",
  )
  doc.addEventListener("click", (event) => {
    for (const menu of menus) {
      if (!menu.querySelector("summary")!.contains(event.target as Node))
        menu.open = false
    }
  })
  doc.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return
    for (const menu of menus) {
      if (menu.open) {
        menu.open = false
        menu.querySelector("summary")!.focus()
      }
    }
  })

  const status = doc.querySelector("#status")!
  for (const row of doc.querySelectorAll(".command")) {
    const button = row.querySelector("button")!
    button.addEventListener("click", async () => {
      try {
        await browser.clipboard.writeText(
          row.querySelector("code")!.textContent,
        )
        status.textContent = button.dataset.copied!
      } catch {
        status.textContent = button.dataset.failed!
      }
    })
  }
}
