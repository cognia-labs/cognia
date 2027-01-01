import assert from "node:assert/strict"
import test from "node:test"

import {
  containerQueries,
  countsDelta,
  exposesHostCounters,
  hostCountsOf,
  hostGaugesOf,
  instantValue,
  parseExposition,
  scrapeMetrics,
  sumOf,
} from "./metrics.ts"

// The shape crates/cognia-companion/src/metrics{,/turns}.rs renders.
const PAGE = `# HELP cognia_turns_total Chat turns the Host settled.
# TYPE cognia_turns_total counter
cognia_turns_total{rail="member-chat",outcome="completed",failure_class=""} 40
cognia_turns_total{rail="builtin",outcome="completed",failure_class=""} 2
cognia_turns_total{rail="member-chat",outcome="failed",failure_class="provider"} 3
cognia_turns_total{rail="other",outcome="cancelled",failure_class=""} 1
# TYPE cognia_rpc_rejections_total counter
cognia_rpc_rejections_total{plane="public",reason="capacity"} 5
cognia_rpc_rejections_total{plane="public",reason="rate_limited"} 7
cognia_rpc_rejections_total{plane="public",reason="quota_exceeded"} 2
cognia_rpc_rejections_total{plane="public",reason="unavailable"} 9
cognia_rpc_rejections_total{plane="internal",reason="capacity"} 100
# TYPE cognia_rpc_in_flight gauge
cognia_rpc_in_flight{plane="public"} 12
cognia_rpc_in_flight{plane="internal"} 4
cognia_brain_rss_bytes 1048576
cognia_person_brains_running 2
cognia_person_brain_rss_bytes{account="pb_a"} 300
cognia_person_brain_rss_bytes{account="pb_b"} 200
odd_metric{label="a \\"quoted\\" \\\\ value\\n"} NaN 1700000000000
`

test("an exposition's samples keep their labels, escapes and special values", () => {
  const samples = parseExposition(PAGE)
  const odd = samples.find((sample) => sample.name === "odd_metric")!
  assert.equal(odd.labels.label, 'a "quoted" \\ value\n')
  assert.ok(Number.isNaN(odd.value))
  assert.equal(sumOf(samples, "cognia_turns_total", { outcome: "completed" }), 42)
  assert.equal(sumOf(samples, "cognia_turns_total", { outcome: "nope" }), null)
  assert.throws(() => parseExposition("<html>login</html>"), /line 1 is not a sample/)
  assert.throws(() => parseExposition("cognia_turns_total"), /has no value/)
})

test("the Host's counts sum every rail and only the public plane's capacity refusals", () => {
  const counts = hostCountsOf(parseExposition(PAGE))
  assert.deepEqual(counts, {
    completed: 42,
    failed: 3,
    cancelled: 1,
    rateLimited: 7,
    quotaExceeded: 2,
    capacity: 5,
  })
  assert.deepEqual(hostCountsOf([]), {
    completed: 0,
    failed: 0,
    cancelled: 0,
    rateLimited: 0,
    quotaExceeded: 0,
    capacity: 0,
  })
  assert.deepEqual(countsDelta(counts, { ...counts, completed: 40, capacity: 1 }), {
    completed: 2,
    failed: 0,
    cancelled: 0,
    rateLimited: 0,
    quotaExceeded: 0,
    capacity: 4,
  })
  assert.deepEqual(hostGaugesOf(parseExposition(PAGE)), {
    rpcInFlight: 12,
    brainRssBytes: 1048576,
    personBrainsRunning: 2,
    personBrainRssBytes: 500,
  })
  assert.deepEqual(hostGaugesOf([]), {
    rpcInFlight: null,
    brainRssBytes: null,
    personBrainsRunning: null,
    personBrainRssBytes: null,
  })
})

test("a scrape refuses a page that is not the Host's counters", async () => {
  const answer =
    (body: string, status = 200) =>
    async () =>
      new Response(body, { status })
  const ok = await scrapeMetrics({ url: "http://h/metrics", fetchImpl: answer(PAGE) })
  assert.equal(ok.ok, true)
  assert.ok(exposesHostCounters(PAGE))
  const old = await scrapeMetrics({
    url: "http://h/metrics",
    fetchImpl: answer("# TYPE cognia_rpc_in_flight gauge\ncognia_rpc_in_flight 1\n"),
  })
  assert.equal(old.ok, false)
  assert.match(!old.ok ? old.error : "", /does not declare cognia_turns_total/)
  const refused = await scrapeMetrics({ url: "http://h/metrics", fetchImpl: answer("no", 401) })
  assert.match(!refused.ok ? refused.error : "", /answered 401/)
  const down = await scrapeMetrics({
    url: "http://h/metrics",
    fetchImpl: async () => {
      throw new Error("ECONNREFUSED")
    },
  })
  assert.match(!down.ok ? down.error : "", /ECONNREFUSED/)

  let seen: Headers | undefined
  await scrapeMetrics({
    url: "http://h/metrics",
    token: "op-token",
    fetchImpl: async (_url, init) => {
      seen = new Headers(init?.headers)
      return new Response(PAGE)
    },
  })
  assert.equal(seen?.get("authorization"), "Bearer op-token")
})

test("cAdvisor's queries select the container by name, and an empty answer is null", () => {
  const queries = containerQueries("compose-cognia-server-.*")
  assert.equal(
    queries.cpu,
    'sum(rate(container_cpu_usage_seconds_total{name=~"compose-cognia-server-.*"}[30s]))'
  )
  assert.equal(
    queries.memory,
    'sum(container_memory_working_set_bytes{name=~"compose-cognia-server-.*"})'
  )
  assert.equal(
    instantValue({
      status: "success",
      data: { result: [{ value: [1, "0.5"] }, { value: [1, "0.25"] }] },
    }),
    0.75
  )
  assert.equal(instantValue({ status: "success", data: { result: [] } }), null)
  assert.equal(instantValue({ status: "error" }), null)
})
