import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"

import { appLinkFilter } from "./android-release.mjs"

// Android App Links (F5, plan docs/plans/2026-12-03-mobile-share-links-snapshot-protection.md
// WP2): the manifest claims the share service's host, the parser
// (lib/navigation/cognia-deeplink.ts) claims the same host, and the share
// Worker in cognia-services vouches for this package on it.
const repo = new URL("../../", import.meta.url)
const read = (file) => readFileSync(new URL(file, repo), "utf8")
const manifest = read("mobile/android/app/src/main/AndroidManifest.xml")

test("one verified filter claims the pairing page and the share viewer, path by path", () => {
  assert.equal(manifest.match(/android:autoVerify="true"/g)?.length, 1)
  const filter = appLinkFilter(manifest)
  assert.deepEqual(filter.actions, ["android.intent.action.VIEW"])
  assert.deepEqual(filter.categories.sort(), [
    "android.intent.category.BROWSABLE",
    "android.intent.category.DEFAULT",
  ])
  assert.deepEqual(filter.schemes, ["https"])
  assert.deepEqual(filter.hosts, ["share.cognia.cn"])
  assert.deepEqual(filter.paths, ["/pair", "/pair/", "/share/view", "/share/view/"])
  assert.equal(filter.prefixOrPattern, false, "never a path prefix or pattern")
})

test("the claimed host is the share service a production build talks to", () => {
  // The parser claims links on `defaultShareBaseUrl()`; a production build
  // leaves NEXT_PUBLIC_SHARE_URL unset and gets this fallback.
  const endpoint = read("lib/share/default-endpoint.ts")
  const fallback = /process\.env\.NEXT_PUBLIC_SHARE_URL \?\? "([^"]+)"/.exec(endpoint)?.[1]
  assert.ok(fallback, "lib/share/default-endpoint.ts names its fallback share URL")
  const url = new URL(fallback)
  assert.equal(url.protocol, "https:")
  assert.equal(url.pathname, "/")
  assert.deepEqual(appLinkFilter(manifest).hosts, [url.hostname])
})

// Reads the share Worker from a checkout of the pinned cognia-services
// revision; CI's pinned-services lane sets COGNIA_SERVICES_ROOT.
const servicesCheckout = process.env.COGNIA_SERVICES_ROOT

test(
  "the share Worker vouches for this package on the claimed host",
  { skip: !servicesCheckout && "needs COGNIA_SERVICES_ROOT (pnpm cognia-services:fetch)" },
  () => {
    const worker = path.join(servicesCheckout, "services", "share-server", "worker")
    const appLinks = readFileSync(path.join(worker, "src", "app-links.ts"), "utf8")
    const workerPackage = /ANDROID_APP_LINK_PACKAGE = "([^"]+)"/.exec(appLinks)?.[1]
    const applicationId = /applicationId "([^"]+)"/.exec(read("mobile/android/app/build.gradle"))?.[1]
    assert.ok(applicationId)
    assert.equal(workerPackage, applicationId)
    const wrangler = readFileSync(path.join(worker, "wrangler.toml"), "utf8")
    const [host] = appLinkFilter(manifest).hosts
    assert.match(
      wrangler,
      new RegExp(`pattern = "${host.replaceAll(".", "\\.")}/\\.well-known/assetlinks\\.json"`)
    )
  }
)
