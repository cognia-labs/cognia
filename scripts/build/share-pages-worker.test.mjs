import assert from "node:assert/strict"
import { test } from "node:test"

import sharePagesWorker from "../../public/_worker.js"

// The share host's Pages Function (public/_worker.js). It lives in public/ so
// the export uploads it; its test lives here so the export does not.

function route(url, applicationId, method = "GET") {
  const served = []
  const env = {
    SHARE_IOS_APPLICATION_ID: applicationId,
    ASSETS: {
      fetch(request) {
        served.push(new URL(request.url).pathname + new URL(request.url).search)
        return new Response("asset", { status: 200 })
      },
    },
  }
  const response = sharePagesWorker.fetch(new Request(url, { method }), env)
  return { response, served }
}

const HOST = "https://share.example"

test("serves the viewer, the pairing page and real files", async () => {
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
    assert.equal((await response).status, 200, path)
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

test("serves the signed iOS app association directly on the Pages host", async () => {
  const url = HOST + "/.well-known/apple-app-site-association"
  const appID = "ABCDE12345.com.cognia.mobile"
  const { response, served } = route(url, appID)
  assert.equal(response.status, 200)
  assert.deepEqual(served, [])
  assert.equal(response.headers.get("location"), null)
  assert.match(response.headers.get("content-type"), /^application\/json/)
  assert.deepEqual(await response.json(), {
    applinks: {
      details: [
        {
          appIDs: [appID],
          components: [
            { "/": "/pair" },
            { "/": "/pair/" },
            { "/": "/share/view" },
            { "/": "/share/view/" },
          ],
        },
      ],
    },
  })
  const head = route(url, appID, "HEAD").response
  assert.equal(head.status, 200)
  assert.equal(await head.text(), "")
  assert.equal(route(url, appID, "POST").response.status, 405)
})

test("an unconfigured iOS host never advertises an app or redirects to the web viewer", () => {
  for (const id of [undefined, "", "ABCDE12345.com.cognia.mobile.share", "com.cognia.mobile"]) {
    const { response, served } = route(HOST + "/.well-known/apple-app-site-association", id)
    assert.equal(response.status, 404)
    assert.equal(response.headers.get("location"), null)
    assert.deepEqual(served, [])
  }
})

test("can verify the public viewer build from a different app origin (S10, S39)",async()=>{
  const {response}=route(HOST+"/share/view")
  const viewer=await response
  assert.equal(viewer.headers.get("access-control-allow-origin"),"*")
  assert.equal(await viewer.text(),"asset")
  assert.equal(route(HOST+"/pair").response.headers.has("access-control-allow-origin"),false)
})
