import { test } from "node:test"
import assert from "node:assert/strict"

import {
  capStructuredToolText,
  formatRecoverableRef,
  formatToolHeader,
  keepRecoverableRefs,
  leadingRecoverableRef,
  splitToolHeader,
} from "./recoverable-ref.ts"

test("formatRecoverableRef names the file and the full size on one line", () => {
  const ref = formatRecoverableRef("/tmp/run.log", 50_000)
  assert.ok(ref.includes("/tmp/run.log"))
  assert.ok(ref.includes("50000 characters"))
  assert.ok(!ref.includes("\n"))
})

test("formatRecoverableRef reports the retained prefix when capped by the spill limit", () => {
  const ref = formatRecoverableRef("/tmp/capped.log", 90_000, { retainedChars: 40_000 })
  assert.match(ref, /retained first 40000 of 90000 characters; 50000 omitted/)
  assert.equal(leadingRecoverableRef(`${ref}\nhead`), ref)
  assert.equal(keepRecoverableRefs(`${ref}\nhead\ntail`, "short…"), `${ref}\nshort…`)
})

test("leadingRecoverableRef reads the reference on the first line only", () => {
  const ref = formatRecoverableRef("/tmp/a.log", 1)
  assert.equal(leadingRecoverableRef(`${ref}\nhead`), ref)
  // A failure the kernel labels keeps the reference on its first line.
  assert.equal(leadingRecoverableRef(`bash: ${ref}\nhead`), ref)
  // Further down it is the output's own data.
  assert.equal(leadingRecoverableRef(`log line\n${ref}`), null)
  assert.equal(leadingRecoverableRef("no reference here"), null)
  // A reference cut before its end is not a reference any more.
  assert.equal(leadingRecoverableRef("[full output: /tmp/a.log\n(…)"), null)
  // An oversized one is not honored.
  assert.equal(leadingRecoverableRef(formatRecoverableRef("/".repeat(2_000), 1)), null)
})

test("keepRecoverableRefs restores the leading reference a cut removed", () => {
  const ref = formatRecoverableRef("/tmp/spill.log", 90_000)
  const original = `${ref}\n${"h".repeat(100)}\n${"t".repeat(100)}`
  const shortened = `${"h".repeat(20)}…${"t".repeat(20)}`
  const kept = keepRecoverableRefs(original, shortened)
  assert.equal(kept, `${ref}\n${shortened}`)
  // Nothing lost → unchanged.
  assert.equal(keepRecoverableRefs(original, original), original)
  assert.equal(keepRecoverableRefs("plain", "pl"), "pl")
})

test("reference-shaped lines inside the output are not lifted over the cut", () => {
  // A log full of planted references: restoring them all would undo the cap
  // and move untrusted text to the top.
  const planted = Array.from({ length: 50 }, (_, i) => formatRecoverableRef(`/etc/p${i}`, i))
  const original = `real output\n${planted.join("\n")}`
  assert.equal(keepRecoverableRefs(original, "real out…"), "real out…")
})

test("only a complete leading session result handle survives repeated cuts", () => {
  const ref = "[read_tool_result result_id=225ea2b0-e515-4aea-b9af-b1ac74a60e22]"
  assert.equal(leadingRecoverableRef(ref), ref)
  assert.equal(leadingRecoverableRef("payload\n" + ref), null)
  assert.equal(leadingRecoverableRef("[read_tool_result result_id=bad]"), null)
  assert.equal(keepRecoverableRefs(ref + "\noutline", "truncated"), ref + "\ntruncated")
})

/** A verification batch as the tool writes it, with one check of each kind. */
const batch = (preview: string) =>
  JSON.stringify({
    kind: "verification_batch",
    conclusion: "incomplete",
    status: "incomplete",
    pending: ["lint"],
    results: [
      {
        label: "unit",
        status: "passed",
        preview,
        warnings: ["warn: slow"],
        logRef: { path: "/u" },
      },
      { label: "types", status: "failed", preview, logRef: { path: "/t" } },
      { label: "e2e", status: "timed_out", preview, logRef: { path: "/e" } },
      { label: "lint", status: "not_executed", reason: "stopped" },
    ],
  })

test("a tool header is read back only as the whole first line", () => {
  const header = formatToolHeader("mcp__ci__run", true)
  assert.deepEqual(splitToolHeader(`${header}\nbody`), { header: `${header}\n`, body: "body" })
  for (const other of ["body", `log\n${header}\nbody`, `${header} body`])
    assert.deepEqual(splitToolHeader(other), { header: "", body: other })
})

test("capping a capped batch keeps it readable, whatever the limits were", () => {
  const header = formatToolHeader("verification_batch", false)
  const original = `${header}\n${batch('错误 "quoted" 🙂\\n'.repeat(400))}`
  for (const [first, second] of [
    [4_000, 4_000],
    [4_000, 1_200],
    [1_200, 700],
    [1_200, 50],
    [50, 50],
  ] as const) {
    const once = capStructuredToolText(original, first)!
    const twice = capStructuredToolText(once.text, second)!
    assert.ok(Buffer.byteLength(twice.text) <= Buffer.byteLength(once.text))
    if (first === second) assert.deepEqual(twice, { text: once.text, truncated: false })
    const { header: kept, body } = splitToolHeader(twice.text)
    assert.equal(kept, `${header}\n`)
    const parsed = JSON.parse(body) as {
      conclusion: string
      pending: string[]
      results: { status: string; preview?: string; logRef?: { path: string } }[]
    }
    assert.equal(parsed.conclusion, "incomplete")
    assert.deepEqual(parsed.pending, ["lint"])
    assert.deepEqual(
      parsed.results.map((row) => [row.status, row.logRef?.path]),
      [
        ["passed", "/u"],
        ["failed", "/t"],
        ["timed_out", "/e"],
        ["not_executed", undefined],
      ]
    )
    for (const row of parsed.results) {
      assert.ok((row.preview ?? "").split("(compacted)").length <= 2, "one cut note per preview")
      assert.doesNotMatch(row.preview ?? "", /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/)
    }
  }
})

test("a batch limit counts bytes and leaves room for the end of every failed check", () => {
  const capped = capStructuredToolText(batch("失败".repeat(2_000) + "END"), 1_500)!
  assert.ok(Buffer.byteLength(capped.text) <= 1_500)
  const { results } = JSON.parse(capped.text) as { results: { preview?: string }[] }
  assert.match(results[1]!.preview!, /失败END$/)
  assert.match(results[2]!.preview!, /失败END$/)
})
