import { test } from "node:test"
import assert from "node:assert/strict"

import { formatRecoverableRef, formatToolHeader } from "./recoverable-ref.ts"
import { capResultBlocks, capResultText, resultByteLimit } from "./result-budget.ts"

const text = (value: string) => ({ type: "text", text: value })
const textsOf = (blocks: readonly unknown[]) =>
  (blocks as { type: string; text: string }[])
    .filter((block) => block.type === "text")
    .map((block) => block.text)
/** Bytes of tool output left, without the notes a cap adds around it. */
const bodyBytes = (blocks: readonly unknown[]) =>
  textsOf(blocks).reduce(
    (sum, value) =>
      sum +
      Buffer.byteLength(
        value.replace(/^\[tool: [^\n]*\n/, "").replace(/\n\.\.\. \(tool result truncated.*$/, "")
      ),
    0
  )

test("a token setting stands for four UTF-8 bytes each, and a missing one for no limit", () => {
  assert.equal(resultByteLimit(500), 2_000)
  for (const none of [undefined, null, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, "500"])
    assert.equal(resultByteLimit(none), null)
})

test("Chinese text gets the same budget as English, and no character is split", () => {
  const english = capResultText("x".repeat(9_000), 2_000)
  const chinese = capResultText("测".repeat(9_000), 2_000)
  assert.equal(bodyBytes([text(english)]), 2_000)
  assert.equal(bodyBytes([text(chinese)]), 1_998)
  const emoji = capResultText("🙂".repeat(900), 2_001)
  assert.equal(bodyBytes([text(emoji)]), 2_000)
  assert.doesNotMatch(emoji, /\uFFFD|[\uD800-\uDBFF](?![\uDC00-\uDFFF])/)
})

test("many blocks share one budget instead of each getting a whole one", () => {
  const capped = capResultBlocks(
    Array.from({ length: 4 }, () => text("x".repeat(5_000))),
    2_000
  )
  assert.equal(capped.length, 4)
  assert.equal(bodyBytes(capped), 2_000)
})

test("a short block keeps all of its text and leaves the rest to the long ones", () => {
  const image = { type: "image", data: "i".repeat(50_000) }
  const capped = capResultBlocks(
    [text("Found 2 files."), text("a".repeat(9_000)), image, text("b".repeat(9_000))],
    2_014
  )
  assert.equal(textsOf(capped)[0], "Found 2 files.")
  assert.ok(textsOf(capped)[1]!.startsWith("a".repeat(1_000) + "\n"))
  assert.ok(textsOf(capped)[2]!.startsWith("b".repeat(1_000) + "\n"))
  assert.equal(capped[2], image, "media is never cut or counted")
})

test("too many blocks for a useful share are served in order, and the cut is stated", () => {
  const ref = formatRecoverableRef("/tmp/run.log", 90_000)
  const blocks = [
    ...Array.from({ length: 50 }, (_, at) => text(`${at}:`.padEnd(200, "x"))),
    text(`${ref}\n${"y".repeat(200)}`),
  ]
  const capped = capResultBlocks(blocks, 500)
  const out = textsOf(capped)
  assert.deepEqual(out.slice(0, 2), textsOf(blocks).slice(0, 2))
  assert.ok(out[2]!.startsWith("2:"))
  assert.equal(out.length, 5)
  assert.ok(out[3]!.startsWith(ref), "a block that says where the rest is keeps saying it")
  assert.match(out[4]!, /tool result truncated/)
  assert.equal(capResultBlocks(capped, 500), capped)
})

test("the same limit again changes nothing, and a smaller one leaves one header and one note", () => {
  const ref = formatRecoverableRef("/tmp/run.log", 90_000)
  const header = formatToolHeader("bash", false)
  for (const original of ["测试 output ".repeat(500), `${ref}\n${"h".repeat(6_000)}`]) {
    const once = capResultText(original, 1_000, header)
    assert.equal(capResultText(once, 1_000, header), once)
    const smaller = capResultText(once, 400, header)
    assert.ok(Buffer.byteLength(smaller) < Buffer.byteLength(once))
    assert.equal(smaller.split(header).length, 2)
    assert.equal(smaller.split("(tool result truncated").length, 2)
    assert.equal(capResultText(smaller, 400, header), smaller)
    if (original.startsWith(ref)) assert.equal(smaller.split("\n")[0], ref)
  }
})
