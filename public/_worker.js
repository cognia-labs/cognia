// Cloudflare Pages Function (advanced mode) for the public share host
// (share.cognia.cn) — ADR-0037 Phase 4, services/share-server/pages/README.md.
//
// The whole app static export is uploaded to the Pages project so /share/view
// can reuse the app runtime (A2UI renderer, Tailwind, Next client). Only the
// viewer and /pair (browser pairing onboarding for relay remote access) are
// public pages. Assets and the iOS association are served directly. Other
// routes redirect to the viewer. The cognia-share Worker's zone routes handle
// the /v1/* JSON API and Android's assetlinks.json before they reach Pages.
//
// Inert outside Pages: Tauri/Capacitor serve the bundle over custom protocols
// and `next dev` treats this as a plain public/ asset.
// scripts/build/share-pages-worker.test.mjs pins the routing table.

/** A file name with an extension, whatever its length (`.webmanifest`). */
const ASSET_FILE = /\.[a-z0-9]+$/i

const sharePagesWorker = {
  fetch(request, env) {
    const url = new URL(request.url)
    const path = url.pathname
    // The Android association has a dedicated zone route. Apple requests this
    // extensionless URL from Pages and needs the JSON without a redirect.
    if (path === "/.well-known/apple-app-site-association") {
      if (request.method !== "GET" && request.method !== "HEAD")
        return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } })
      const appID = env.SHARE_IOS_APPLICATION_ID
      if (!/^[A-Z0-9]{10}\.com\.cognia\.mobile$/.test(appID))
        return new Response(null, { status: 404 })
      const components = ["/pair", "/pair/", "/share/view", "/share/view/"].map((path) => ({
        "/": path,
      }))
      return new Response(
        request.method === "HEAD"
          ? null
          : JSON.stringify({ applinks: { details: [{ appIDs: [appID], components }] } }),
        { headers: { "Content-Type": "application/json" } }
      )
    }
    // `/pair/` is the pairing page under its non-canonical spelling. Send it
    // to `/pair` with its query; the browser carries the `#payload=` fragment
    // (lib/qr/pair-link.ts) across the redirect.
    if (path === "/pair/") {
      url.pathname = "/pair"
      return Response.redirect(url.toString(), 308)
    }
    const isViewer = path === "/share/view" || path.startsWith("/share/view/")
    const isPair = path === "/pair"
    const fileName = path.slice(path.lastIndexOf("/") + 1)
    const isAsset = path.startsWith("/_next/") || ASSET_FILE.test(fileName)
    if (path === "/share/view") {
      return Promise.resolve(env.ASSETS.fetch(request)).then((asset) => {
        const response = new Response(asset.body, asset)
        response.headers.set("Access-Control-Allow-Origin", "*")
        return response
      })
    }
    if (isViewer || isPair || isAsset) return env.ASSETS.fetch(request)
    url.pathname = "/share/view"
    url.search = ""
    return Response.redirect(url.toString(), 302)
  },
}

export default sharePagesWorker
