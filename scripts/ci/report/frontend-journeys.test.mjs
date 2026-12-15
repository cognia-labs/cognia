import assert from "node:assert/strict"
import { test } from "node:test"
import { collectJourneys, compareJourneys } from "./frontend-journeys.mjs"

const identity = { commit: "abc", variant: "web", e2e: true, sameOriginHost: false }
const build = JSON.stringify(identity)
function reportFor(measurements) {
  const attachments = Object.entries(measurements).map(([name, value]) => ({
    name,
    contentType: "application/json",
    body: Buffer.from(JSON.stringify(value)).toString("base64"),
  }))
  const tests = [{ results: [{ status: "passed", attachments }] }]
  return { suites: [{ suites: [{ specs: [{ tests }] }] }] }
}
const chat = {
  "chat-render-perf": { build },
  "chat-render-perf-stream": { boot: { build } },
  "remote-stream-perf": { build, tokens: 1100 },
}
const web = {
  ...chat,
  "share-import-navigation": { build },
  "public-share-body": { build },
  "public-share-visits": [100, 30, 20, 40].map((visibleMs) => ({
    build,
    scenario: "encrypted-share-v1",
    visibleMs,
    jsTransfer: 8,
  })),
}
test("web and mobile measurements exclude unrelated attachments", () => {
  const results = collectJourneys(reportFor({ ...web, diagnostic: {} }), "chromium", "abc")
  assert.deepEqual(results.measurements, web)
  assert.deepEqual(results.build, identity)
  assert.deepEqual(collectJourneys(reportFor(chat), "mobile-pixel-7", "abc").measurements, chat)
})

test("compare only like-for-like journeys and keep warm median separate from cold", () => {
  const current = collectJourneys(reportFor(web), "chromium", "abc")
  const base = structuredClone(current)
  base.build.commit = "def"
  base.measurements["public-share-visits"][0].visibleMs = 80
  const result = compareJourneys(current, base)
  assert.equal(result.baseCommit, "def")
  assert.deepEqual(result.metrics["share.cold.visibleMs"], { value: 100, delta: 20 })
  assert.deepEqual(result.metrics["share.warmMedian.visibleMs"], { value: 30, delta: 0 })
  for (const change of [
    (x) => (x.project = "mobile-pixel-7"),
    (x) => (x.build.e2e = false),
    (x) => (x.measurements["chat-render-perf"].dataset = "other"),
    (x) => delete x.measurements["public-share-visits"][0].scenario,
  ]) {
    const foreign = structuredClone(base)
    change(foreign)
    assert.equal(compareJourneys(current, foreign).baseCommit, null)
  }
})
test("a skipped journey, missing cold run, or foreign build must not produce a baseline", () => {
  assert.throws(() => collectJourneys(reportFor(chat), "chromium", "abc"), /missing/)
  assert.throws(
    () => collectJourneys(reportFor({ ...web, "public-share-visits": [] }), "chromium", "abc"),
    /visits/
  )
  assert.throws(() => collectJourneys(reportFor(web), "chromium", "other"), /build/)
  const stale = structuredClone(web)
  stale["public-share-visits"][3].build = JSON.stringify({ ...identity, e2e: false })
  assert.throws(() => collectJourneys(reportFor(stale), "chromium", "abc"), /build/)
})
