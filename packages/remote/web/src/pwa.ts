export async function registerRemoteWorker(browser: {
  isSecureContext: boolean
  navigator: { serviceWorker?: Pick<ServiceWorkerContainer, "register"> }
}) {
  try {
    if (browser.isSecureContext && browser.navigator.serviceWorker)
      await browser.navigator.serviceWorker.register("/sw.js", {
        scope: "/",
        updateViaCache: "none",
      })
  } catch {
    // Installation support is optional. Remote must still work in a browser
    // with blocked service workers or unavailable browser storage.
  }
}
