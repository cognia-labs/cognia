/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import {
  appendGatewayRequestLog,
  clearGatewayRequestLog,
  filterGatewayRequestLog,
  GATEWAY_REQUEST_LOG_CAP,
  groupGatewayRequestsBySession,
  listGatewayRequestLog,
  summarizeGatewayUsage,
  summarizePerKeyUsage,
} from "./gateway-request-log"
import { getDb } from "./schema"
import type { GatewayRequestLogRow } from "@/types/gateway"

function row(
  id: string,
  at: string,
  over: Partial<GatewayRequestLogRow> = {}
): GatewayRequestLogRow {
  return {
    id,
    at,
    route: "/v1/chat/completions",
    remoteIp: "127.0.0.1",
    keyId: "k1",
    model: "fast",
    providerId: "groq",
    status: 200,
    latencyMs: 10,
    inputTokens: 5,
    outputTokens: 7,
    error: null,
    stream: false,
    ...over,
  }
}

// Cold-opening the versioned CogniaDB under fake-indexeddb can exceed the
// default 5s hook timeout on the first test; give it headroom.
beforeEach(async () => {
  await getDb().gatewayRequestLog.clear()
}, 30_000)

it("groups requests by opaque session ids and links only identified groups to the existing ledger", () => {
  const rows = [
    row("new-a", "4", { sessionId: "session-a" }),
    row("legacy", "3"),
    row("b", "2", { sessionId: "__proto__" }),
    row("old-a", "1", { sessionId: "session-a" }),
  ]
  const groups = groupGatewayRequestsBySession(rows)
  expect(
    groups.map((group) => [
      group.sessionId,
      group.usageSessionId,
      group.rows.map((entry) => entry.id),
    ])
  ).toEqual([
    ["session-a", "gateway:session-a", ["new-a", "old-a"]],
    [null, null, ["legacy"]],
    ["__proto__", "gateway:__proto__", ["b"]],
  ])
})

it("links an external agent's task group to the conversation its usage is filed under (F02)", () => {
  const groups = groupGatewayRequestsBySession([
    row("late", "2", { sessionId: "task-1", conversationId: "chat-1" }),
    // Stored before the task was attributed: the group still links to its chat.
    row("early", "1", { sessionId: "task-1" }),
  ])
  expect(groups).toEqual([
    expect.objectContaining({ sessionId: "task-1", usageSessionId: "chat-1" }),
  ])
})

describe("gateway-request-log CRUD", () => {
  it("appends and lists newest-first", async () => {
    await appendGatewayRequestLog(row("a", "2026-07-03T00:00:01Z"))
    await appendGatewayRequestLog(row("b", "2026-07-03T00:00:02Z"))
    await appendGatewayRequestLog(row("c", "2026-07-03T00:00:03Z"))
    const rows = await listGatewayRequestLog()
    expect(rows.map((r) => r.id)).toEqual(["c", "b", "a"])
  })

  it("filters by outcome, keyId and model substring", async () => {
    await appendGatewayRequestLog(
      row("ok", "2026-07-03T00:00:01Z", { status: 200, model: "gpt-4o" })
    )
    await appendGatewayRequestLog(
      row("err", "2026-07-03T00:00:02Z", { status: 429, model: "fast", keyId: "k2" })
    )
    expect((await listGatewayRequestLog({ outcome: "errors" })).map((r) => r.id)).toEqual(["err"])
    expect((await listGatewayRequestLog({ outcome: "ok" })).map((r) => r.id)).toEqual(["ok"])
    expect((await listGatewayRequestLog({ keyId: "k2" })).map((r) => r.id)).toEqual(["err"])
    expect((await listGatewayRequestLog({ model: "GPT" })).map((r) => r.id)).toEqual(["ok"])
  })

  it("respects the row limit", async () => {
    await appendGatewayRequestLog(row("a", "2026-07-03T00:00:01Z"))
    await appendGatewayRequestLog(row("b", "2026-07-03T00:00:02Z"))
    expect((await listGatewayRequestLog({ limit: 1 })).map((r) => r.id)).toEqual(["b"])
  })

  it("finds an exact session beyond the newest filtered window and keeps legacy rows", async () => {
    await getDb().gatewayRequestLog.bulkPut([
      row("session-old", "2026-07-03T00:00:00Z", { sessionId: "session-a" }),
      ...Array.from({ length: 450 }, (_, index) =>
        row(
          `new-${index}`,
          `2026-07-04T00:${String(Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}Z`,
          { sessionId: "session-ab" }
        )
      ),
      row("legacy", "2026-07-05T00:00:00Z"),
    ])
    expect(
      (await listGatewayRequestLog({ sessionId: "session-a", limit: 1 })).map((entry) => entry.id)
    ).toEqual(["session-old"])
    expect((await listGatewayRequestLog({ limit: 1 })).map((entry) => entry.id)).toEqual(["legacy"])
  })

  it("still fills a filtered page from beyond the first `limit` rows", async () => {
    // Unfiltered reads fetch exactly `limit`; a filtered one must look further
    // back, or a page of errors would come up short behind recent successes.
    await appendGatewayRequestLog(row("old-err", "2026-07-03T00:00:01Z", { status: 500 }))
    await appendGatewayRequestLog(row("new-ok-1", "2026-07-03T00:00:02Z"))
    await appendGatewayRequestLog(row("new-ok-2", "2026-07-03T00:00:03Z"))
    expect((await listGatewayRequestLog({ limit: 1, outcome: "errors" })).map((r) => r.id)).toEqual(
      ["old-err"]
    )
    expect((await listGatewayRequestLog({ limit: 2 })).map((r) => r.id)).toEqual([
      "new-ok-2",
      "new-ok-1",
    ])
  })

  it("applies quickFilter (failover, stream, synth) inside the scan before limit", async () => {
    await appendGatewayRequestLog(
      row("old-failover", "2026-07-03T00:00:01Z", { fallbackReason: "429 retry" })
    )
    await appendGatewayRequestLog(row("new-stream", "2026-07-03T00:00:02Z", { stream: true }))
    await appendGatewayRequestLog(row("new-synth", "2026-07-03T00:00:03Z", { synthesized: true }))

    expect(
      (await listGatewayRequestLog({ limit: 1, quickFilter: "failover" })).map((r) => r.id)
    ).toEqual(["old-failover"])
    expect(
      (await listGatewayRequestLog({ limit: 1, quickFilter: "stream" })).map((r) => r.id)
    ).toEqual(["new-stream"])
    expect(
      (await listGatewayRequestLog({ limit: 1, quickFilter: "synth" })).map((r) => r.id)
    ).toEqual(["new-synth"])

    // Combined sessionId + keyId + model filter exercises compound filter branches.
    await appendGatewayRequestLog(
      row("combo-hit", "2026-07-03T00:00:04Z", {
        sessionId: "s-combo",
        keyId: "k-combo",
        model: "claude-sonnet-5",
        streamOutcome: "cancelled",
      })
    )
    expect(
      (
        await listGatewayRequestLog({
          sessionId: "s-combo",
          keyId: "k-combo",
          model: "sonnet",
          outcome: "ok",
        })
      ).map((r) => r.id)
    ).toEqual([])
    expect(
      (
        await listGatewayRequestLog({
          sessionId: "s-combo",
          keyId: "k-combo",
          model: "sonnet",
        })
      ).map((r) => r.id)
    ).toEqual(["combo-hit"])
  })

  it("clears the table", async () => {
    await appendGatewayRequestLog(row("a", "2026-07-03T00:00:01Z"))
    await clearGatewayRequestLog()
    expect(await listGatewayRequestLog()).toEqual([])
  })

  it("trims the oldest rows past the cap on insert", async () => {
    const seed: GatewayRequestLogRow[] = []
    for (let i = 0; i < GATEWAY_REQUEST_LOG_CAP; i++) {
      seed.push(row(`seed-${i}`, String(i).padStart(6, "0")))
    }
    await getDb().gatewayRequestLog.bulkPut(seed)
    // One more past the cap → the single oldest row is trimmed.
    await appendGatewayRequestLog(row("newest", "999999"))
    expect(await getDb().gatewayRequestLog.count()).toBe(GATEWAY_REQUEST_LOG_CAP)
    expect(await getDb().gatewayRequestLog.get("seed-0")).toBeUndefined()
    expect(await getDb().gatewayRequestLog.get("newest")).toBeTruthy()
  }, 30_000)
})

describe("gateway-request-log pure helpers", () => {
  it("filterGatewayRequestLog applies every predicate", () => {
    const rows = [
      row("a", "1", { status: 200, model: "gpt-4o", keyId: "k1" }),
      row("b", "2", { status: 500, model: "fast", keyId: "k2" }),
    ]
    expect(filterGatewayRequestLog(rows, {}).length).toBe(2)
    expect(filterGatewayRequestLog(rows, { outcome: "errors" }).map((r) => r.id)).toEqual(["b"])
    expect(filterGatewayRequestLog(rows, { outcome: "ok" }).map((r) => r.id)).toEqual(["a"])
    expect(filterGatewayRequestLog(rows, { keyId: "k1" }).map((r) => r.id)).toEqual(["a"])
    expect(filterGatewayRequestLog(rows, { model: "fa" }).map((r) => r.id)).toEqual(["b"])
  })

  it("summarizeGatewayUsage aggregates tokens/latency/errors", () => {
    expect(summarizeGatewayUsage([])).toEqual({
      requests: 0,
      errors: 0,
      cancelled: 0,
      unknownLatencyCount: 0,
      inputTokens: 0,
      outputTokens: 0,
      avgLatencyMs: 0,
    })
    const rows = [
      row("a", "1", { status: 200, inputTokens: 10, outputTokens: 20, latencyMs: 100 }),
      row("b", "2", { status: 500, inputTokens: 0, outputTokens: null, latencyMs: 300 }),
    ]
    expect(summarizeGatewayUsage(rows)).toEqual({
      requests: 2,
      errors: 1,
      cancelled: 0,
      unknownLatencyCount: 0,
      inputTokens: 10,
      outputTokens: 20,
      avgLatencyMs: 200,
    })
  })

  it("summarizePerKeyUsage groups by key id and skips keyless rows", () => {
    const rows = [
      row("a", "1", { keyId: "k1", status: 200, inputTokens: 10, outputTokens: 5 }),
      row("b", "2", { keyId: "k1", status: 500, inputTokens: 2, outputTokens: 0 }),
      row("c", "3", { keyId: "k2", status: 200, inputTokens: 7, outputTokens: 3 }),
      row("d", "4", { keyId: null, status: 401 }), // rejected before auth → skipped
    ]
    const byKey = summarizePerKeyUsage(rows)
    expect(byKey.get("k1")).toEqual({
      keyId: "k1",
      requests: 2,
      errors: 1,
      inputTokens: 12,
      outputTokens: 5,
    })
    expect(byKey.get("k2")).toEqual({
      keyId: "k2",
      requests: 1,
      errors: 0,
      inputTokens: 7,
      outputTokens: 3,
    })
    expect(byKey.has("")).toBe(false)
    expect(byKey.size).toBe(2)
  })
})

it("counts streamOutcome error on HTTP 200, separates cancelled, and excludes legacy 0 ms placeholders (F02)", () => {
  const rows = [
    row("stream-fail", "1", {
      requestId: "req-1",
      status: 200,
      stream: true,
      streamOutcome: "error",
      latencyMs: 600,
    }),
    row("stream-cancel", "2", {
      requestId: "req-2",
      status: 200,
      stream: true,
      streamOutcome: "cancelled",
      latencyMs: 400,
    }),
    row("legacy-502", "3", {
      status: 502,
      latencyMs: 0,
    }),
  ]
  expect(filterGatewayRequestLog(rows, { outcome: "errors" }).map((r) => r.id)).toEqual([
    "stream-fail",
    "legacy-502",
  ])
  expect(filterGatewayRequestLog(rows, { outcome: "ok" })).toEqual([])
  expect(summarizeGatewayUsage(rows)).toEqual({
    requests: 3,
    errors: 2,
    cancelled: 1,
    unknownLatencyCount: 1,
    inputTokens: 15,
    outputTokens: 21,
    // Only measured rows (600 ms and 400 ms) enter the average; legacy 0 ms 502 is excluded!
    avgLatencyMs: 500,
  })
})
