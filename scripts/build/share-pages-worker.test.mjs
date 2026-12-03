import assert from "node:assert/strict"
import { test } from "node:test"

import sharePagesWorker from "../../public/_worker.js"

// The share host's Pages Function (public/_worker.js). It lives in public/ so
// the export uploads it; its test lives here so the export does not.

function route(url) {
  const served = []
  const env = {
    ASSETS: {
      fetch(request) {
        served.push(new URL(request.url).pathname + new URL(request.url).search)
        return new Response("asset", { status: 200 })
      },
    },
  }
  const response = sharePagesWorker.fetch(new Request(url), env)
  return { response, served }
}

const HOST = "https://share.example"

test("serves the viewer, the pairing page and real files", () => {
  for (const path of [
    "/share/view?c=abc",
    "/share/view/",
    "/pair",
    "/pair?payload=x",
    "/_next/static/chunks/app/layout-1.js",
    "/share/view.txt",
    "/sw.js",
    "/offline.html",
  ]) {
    const { response, served } = route(`${HOST}${path}`)
    assert.equal(response.status, 200, path)
    assert.deepEqual(served, [path], path)
  }
})

test("serves an asset whose extension is longer than eight characters", () => {
  // The audit saw /manifest.webmanifest redirected to the viewer.
  const { response, served } = route(`${HOST}/manifest.webmanifest`)
  assert.equal(response.status, 200)
  assert.deepEqual(served, ["/manifest.webmanifest"])
})

test("sends /pair/ to /pair with its query instead of the viewer", () => {
  const { response, served } = route(`${HOST}/pair/?payload=cgnp3%7Cabc`)
  assert.deepEqual(served, [])
  assert.equal(response.status, 308)
  assert.equal(response.headers.get("location"), `${HOST}/pair?payload=cgnp3%7Cabc`)
})

test("redirects every other route to the viewer without its query", () => {
  for (const path of ["/", "/settings", "/settings/", "/chat?session=1", "/pair/extra"]) {
    const { response, served } = route(`${HOST}${path}`)
    assert.deepEqual(served, [], path)
    assert.equal(response.status, 302, path)
    assert.equal(response.headers.get("location"), `${HOST}/share/view`, path)
  }
})
