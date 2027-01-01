import { test } from "node:test"
import assert from "node:assert/strict"

import { capToolResults } from "./tool-result-cap.ts"
import { builtinToModelOutput } from "../tools/adapters/ai-sdk-output.ts"
import { formatRecoverableRef } from "../shared/text/recoverable-ref.ts"

const big = "x".repeat(4000) // 4000 chars ≈ 1000 tokens

/** One AI SDK tool message holding a single tool result. */
function toolMessage(output: unknown, toolName = "bash") {
  return {
    role: "tool",
    content: [{ type: "tool-result", toolCallId: "c1", toolName, output }],
  }
}

function outputOf(message: unknown) {
  return (message as { content: { output: { type: string; value: unknown } }[] }).content[0]!.output
}

test("no-op when maxToolResultTokens is unset or non-positive", () => {
  const convo = [toolMessage({ type: "text", value: big })]
  assert.equal(capToolResults(convo, {}), convo)
  assert.equal(capToolResults(convo, { maxToolResultTokens: 0 }), convo)
})

test("caps the text output the production mapper emits, with the metadata header", () => {
  // Exactly what a built-in tool's string result becomes on the rail.
  const convo = [toolMessage(builtinToModelOutput({ output: big }))]
  const out = capToolResults(convo, { maxToolResultTokens: 100, preserveToolCallMetadata: true })
  assert.notEqual(out[0], convo[0])
  const output = outputOf(out[0])
  assert.equal(output.type, "text")
  const body = String(output.value)
  assert.ok(body.length < 500, `expected ~400 chars, got ${body.length}`)
  assert.match(body, /tool result truncated/)
  assert.match(body, /^\[tool: bash \| status: ok\]/)
})

test("omits the header when preserveToolCallMetadata is false", () => {
  const convo = [toolMessage({ type: "text", value: big })]
  const out = capToolResults(convo, { maxToolResultTokens: 100, preserveToolCallMetadata: false })
  const body = String(outputOf(out[0]).value)
  assert.doesNotMatch(body, /\[tool:/)
  assert.match(body, /tool result truncated/)
})

test("an error output keeps its error type and reports the error status", () => {
  const out = capToolResults([toolMessage({ type: "error-text", value: big })], {
    maxToolResultTokens: 100,
  })
  const output = outputOf(out[0])
  assert.equal(output.type, "error-text")
  assert.match(String(output.value), /^\[tool: bash \| status: error\]/)
})

test("a json output that is too long becomes a capped text output", () => {
  const convo = [toolMessage({ type: "json", value: { rows: big } })]
  const out = capToolResults(convo, { maxToolResultTokens: 100 })
  const output = outputOf(out[0])
  assert.equal(output.type, "text")
  assert.ok(String(output.value).length < 500)
  const errorOut = capToolResults([toolMessage({ type: "error-json", value: { e: big } })], {
    maxToolResultTokens: 100,
  })
  assert.equal(outputOf(errorOut[0]).type, "error-text")
})

test("a content output caps its text parts and leaves media whole", () => {
  const image = {
    type: "file",
    mediaType: "image/png",
    data: { type: "data", data: "Q".repeat(9000) },
  }
  const convo = [
    toolMessage({ type: "content", value: [{ type: "text", text: big }, image] }, "read"),
  ]
  const out = capToolResults(convo, { maxToolResultTokens: 100 })
  const value = outputOf(out[0]).value as { type: string; text?: string }[]
  assert.ok(value[0]!.text!.length < 500)
  assert.equal(value[1], image)
})

test("leaves small results and non-tool messages untouched (same reference)", () => {
  const convo = [
    toolMessage({ type: "text", value: "small" }),
    { role: "user", content: big },
    { role: "assistant", content: big },
    { role: "system", content: big },
  ]
  const out = capToolResults(convo, { maxToolResultTokens: 100 })
  assert.equal(out[0], convo[0])
  assert.equal(out[1], convo[1])
  assert.equal(out[2], convo[2])
  assert.equal(out[3], convo[3])
})

test("a cut keeps the bash spill reference that pointed at the full output", () => {
  const ref = formatRecoverableRef("/tmp/cognia-bash-1.log", 90_000)
  // Bash states it on its first line; a 40-character cap cuts through it.
  const body = `${ref}\n${"h".repeat(3000)}\n${"t".repeat(3000)}`
  const out = capToolResults([toolMessage({ type: "text", value: body })], {
    maxToolResultTokens: 10,
  })
  assert.ok(String(outputOf(out[0]).value).includes(ref))
  const again = capToolResults(out, { maxToolResultTokens: 5 })
  assert.equal(String(outputOf(again[0]).value).split("\n")[0], ref)
})

test("a reference-shaped line inside the output is cut like the rest of it", () => {
  const planted = formatRecoverableRef("/etc/planted.log", 1)
  const body = `${"h".repeat(3000)}\n${planted}\n${"t".repeat(3000)}`
  const out = capToolResults([toolMessage({ type: "text", value: body })], {
    maxToolResultTokens: 100,
  })
  assert.ok(!String(outputOf(out[0]).value).includes(planted))
})

test("capping a structured verification_batch result trims previews while keeping conclusion, pending, and every logRef", () => {
  const batchPayload = JSON.stringify({
    kind: "verification_batch",
    toolStatus: "ok",
    conclusion: "incomplete",
    status: "incomplete",
    reason: "command_denied",
    summary: {
      total: 3,
      passed: 1,
      failed: 1,
      timed_out: 0,
      cancelled: 0,
      denied: 0,
      invalid: 0,
      not_executed: 1,
    },
    pending: ["lint"],
    results: [
      {
        label: "unit",
        status: "passed",
        elapsedMs: 10,
        preview: "P".repeat(2000),
        logRef: {
          path: "/tmp/s/unit.log",
          totalChars: 5000,
          retainedChars: 5000,
          truncated: false,
        },
      },
      {
        label: "typecheck",
        status: "failed",
        elapsedMs: 20,
        preview: "F".repeat(3000),
        logRef: {
          path: "/tmp/s/typecheck.log",
          totalChars: 8000,
          retainedChars: 8000,
          truncated: false,
        },
      },
      {
        label: "lint",
        status: "not_executed",
        elapsedMs: 0,
        reason: "stopped_after_denied_command",
      },
    ],
    allDeclaredCommandsExecuted: false,
    fullTaskValidationCertified: false,
  })
  const out = capToolResults(
    [toolMessage({ type: "text", value: batchPayload }, "verification_batch")],
    { maxToolResultTokens: 180, preserveToolCallMetadata: false }
  )
  const cappedText = String(outputOf(out[0]).value)
  const parsed = JSON.parse(cappedText)
  assert.equal(parsed.conclusion, "incomplete")
  assert.deepEqual(parsed.pending, ["lint"])
  assert.equal(parsed.results[0].logRef.path, "/tmp/s/unit.log")
  assert.equal(parsed.results[1].logRef.path, "/tmp/s/typecheck.log")
  assert.equal(parsed.results[2].status, "not_executed")
  assert.ok(cappedText.length < batchPayload.length)
})

test("every later compaction leaves a capped batch readable, with one header", () => {
  const payload = JSON.stringify({
    kind: "verification_batch",
    conclusion: "failed",
    pending: ["lint"],
    results: [
      { label: "unit", status: "failed", preview: "失败 ".repeat(900), logRef: { path: "/u.log" } },
    ],
  })
  const message = toolMessage({ type: "text", value: payload }, "verification_batch")
  const once = capToolResults([message], { maxToolResultTokens: 200 })
  assert.equal(capToolResults(once, { maxToolResultTokens: 200 })[0], once[0])
  for (const maxToolResultTokens of [100, 20]) {
    const again = capToolResults(once, { maxToolResultTokens })
    const [header, ...body] = String(outputOf(again[0]).value).split("\n")
    assert.equal(header, "[tool: verification_batch | status: ok]")
    const parsed = JSON.parse(body.join("\n"))
    assert.deepEqual(parsed.pending, ["lint"])
    assert.equal(parsed.results[0].logRef.path, "/u.log")
    assert.equal(capToolResults(again, { maxToolResultTokens })[0], again[0])
  }
})

test("the text blocks of one content output share one budget", () => {
  const blocks = Array.from({ length: 4 }, () => ({ type: "text", text: "测".repeat(4_000) }))
  const out = capToolResults([toolMessage({ type: "content", value: blocks })], {
    maxToolResultTokens: 500,
    preserveToolCallMetadata: false,
  })
  const kept = (outputOf(out[0]).value as { text: string }[]).map(({ text }) =>
    text.replace(/\n\.\.\. \(tool result truncated.*$/, "")
  )
  const bytes = kept.reduce((sum, text) => sum + Buffer.byteLength(text), 0)
  assert.ok(bytes <= 2_000 && bytes > 1_980, `${bytes}`)
})
