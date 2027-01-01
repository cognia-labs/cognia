import { test } from "node:test"
import assert from "node:assert/strict"
import type { ToolDefinition } from "../kernel/define.ts"
import { formatRecoverableRef } from "../../shared/text/recoverable-ref.ts"
import { capToolCallResult, wrapHandlerWithResultCap, wrapDefsWithResultCap } from "./result-cap.ts"

/** The CallToolResult shape these tests build and read back. */
interface TextResult {
  isError?: boolean
  content: { type: string; text: string }[]
}
const asResult = (value: unknown) => value as TextResult

test("capToolCallResult truncates an over-budget text block and marks it", () => {
  const result = { content: [{ type: "text", text: "x".repeat(100) }] }
  const capped = asResult(capToolCallResult(result, 40))
  assert.notEqual(capped, result, "a new result is returned when truncated")
  assert.ok(capped.content[0]!.text.startsWith("x".repeat(40)))
  assert.match(capped.content[0]!.text, /truncated to fit the context window/)
})

test("capToolCallResult returns the same ref when under budget", () => {
  const result = { content: [{ type: "text", text: "short" }] }
  assert.equal(capToolCallResult(result, 40), result)
})

test("capToolCallResult leaves image blocks untouched (no base64 corruption)", () => {
  const result = {
    content: [
      { type: "text", text: "y".repeat(100) },
      { type: "image", data: "QUJD".repeat(50), mimeType: "image/png" },
    ],
  }
  const capped = asResult(capToolCallResult(result, 40))
  // Text capped…
  assert.ok(capped.content[0]!.text.length < 100)
  // …image block preserved byte-for-byte.
  assert.deepEqual(capped.content[1], result.content[1])
})

test("capToolCallResult preserves the isError flag", () => {
  const result = { content: [{ type: "text", text: "z".repeat(100) }], isError: true }
  const capped = asResult(capToolCallResult(result, 40))
  assert.equal(capped.isError, true)
})

test("capToolCallResult passes through a non-CallToolResult shape", () => {
  assert.equal(capToolCallResult(undefined, 40), undefined)
  assert.equal(capToolCallResult("plain", 40), "plain")
  const noContent = { foo: 1 }
  assert.equal(capToolCallResult(noContent, 40), noContent)
})

test("wrapHandlerWithResultCap caps an async handler's returned text", async () => {
  const def = {
    name: "bash",
    handler: async () => ({ content: [{ type: "text", text: "a".repeat(100) }] }),
  }
  const wrapped = wrapHandlerWithResultCap(def, 40)
  const out = asResult(await wrapped.handler({}, {}))
  assert.ok(out.content[0]!.text.length < 100)
  assert.match(out.content[0]!.text, /truncated/)
})

test("wrapHandlerWithResultCap caps a sync-returning handler too", async () => {
  const def = {
    name: "read",
    handler: () => ({ content: [{ type: "text", text: "b".repeat(80) }] }),
  }
  const wrapped = wrapHandlerWithResultCap(def, 20)
  const out = asResult(await wrapped.handler({}, {}))
  assert.ok(out.content[0]!.text.startsWith("b".repeat(20)))
})

test("wrapHandlerWithResultCap returns the def untouched for a non-positive cap", () => {
  const def = { name: "x", handler: async () => ({ content: [] }) }
  assert.equal(wrapHandlerWithResultCap(def, 0), def)
  assert.equal(wrapHandlerWithResultCap(def, NaN), def)
  // An untyped caller can hand over a def with no handler; it is left alone.
  const bare = { name: "y" } as unknown as ToolDefinition
  assert.equal(wrapHandlerWithResultCap(bare, 40).handler, undefined)
})

test("wrapDefsWithResultCap is a no-op (same array ref) when disabled", () => {
  const defs = [{ name: "a", handler: async () => ({ content: [] }) }]
  assert.equal(wrapDefsWithResultCap(defs, undefined), defs)
  assert.equal(wrapDefsWithResultCap(defs, 0), defs)
})

test("wrapDefsWithResultCap converts a token budget to a char budget (≈4/token)", async () => {
  const defs = [
    { name: "bash", handler: async () => ({ content: [{ type: "text", text: "c".repeat(100) }] }) },
  ]
  // 10 tokens ≈ 40 chars.
  const wrapped = wrapDefsWithResultCap(defs, 10)
  const out = asResult(await wrapped[0]!.handler({}, {}))
  assert.ok(out.content[0]!.text.startsWith("c".repeat(40)))
  assert.ok(!out.content[0]!.text.startsWith("c".repeat(41)))
})

test("capToolCallResult preserves bash recoverable refs and structured verification_batch logRefs and pending", () => {
  const ref = formatRecoverableRef("/tmp/cognia-bash-logs/s/run.log", 90_000)
  const bashResult = { content: [{ type: "text", text: `${ref}\n${"x".repeat(500)}` }] }
  const cappedBash = asResult(capToolCallResult(bashResult, 50))
  assert.ok(cappedBash.content[0]!.text.includes(ref))

  const batchJson = JSON.stringify({
    kind: "verification_batch",
    toolStatus: "ok",
    conclusion: "incomplete",
    status: "incomplete",
    reason: "batch_deadline_elapsed",
    summary: {
      total: 2,
      passed: 1,
      failed: 0,
      timed_out: 0,
      cancelled: 0,
      denied: 0,
      invalid: 0,
      not_executed: 1,
    },
    pending: ["e2e"],
    results: [
      {
        label: "unit",
        status: "passed",
        elapsedMs: 12,
        preview: "A".repeat(1000),
        logRef: {
          path: "/tmp/s/unit.log",
          totalChars: 2000,
          retainedChars: 2000,
          truncated: false,
        },
      },
      { label: "e2e", status: "not_executed", elapsedMs: 0, reason: "batch_deadline_elapsed" },
    ],
  })
  const cappedBatch = asResult(
    capToolCallResult({ content: [{ type: "text", text: batchJson }] }, 450)
  )
  const parsed = JSON.parse(cappedBatch.content[0]!.text)
  assert.deepEqual(parsed.pending, ["e2e"])
  assert.equal(parsed.results[0].logRef.path, "/tmp/s/unit.log")
})

test("the blocks of one result share the cap, and a second cap changes nothing", () => {
  const result = {
    isError: true,
    content: [
      { type: "text", text: "summary" },
      { type: "text", text: "测".repeat(3_000) },
      { type: "image", data: "i".repeat(9_000), mimeType: "image/png" },
      { type: "text", text: "x".repeat(9_000) },
    ],
  }
  const capped = asResult(capToolCallResult(result, 2_007))
  const [summary, chinese, image, english] = capped.content
  assert.equal(capped.isError, true)
  assert.equal(summary!.text, "summary")
  assert.ok(chinese!.text.startsWith("测".repeat(333) + "\n"))
  assert.equal(image, result.content[2])
  assert.ok(english!.text.startsWith("x".repeat(1_000) + "\n"))
  assert.equal(capToolCallResult(capped, 2_007), capped)
})
