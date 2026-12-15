import { test } from "node:test"
import assert from "node:assert/strict"
import { createPruneOverlay } from "./projection-prune.ts"
import { formatRecoverableRef } from "../shared/text/recoverable-ref.ts"

function sample() {
  const ref = formatRecoverableRef("/tmp/result.txt", 50000)
  const media = { type: "file", mediaType: "image/png", data: "eA==" }
  const user = { role: "user", content: [media, { type: "text", text: "current" }] }
  const history = [
    { role: "system", content: "preserve" },
    { role: "user", content: [{ ...media }, { type: "text", text: "original" }] },
    {
      role: "assistant",
      content: [{ type: "tool-call", toolCallId: "a", toolName: "bash", input: {} }],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "a",
          toolName: "bash",
          output: { type: "error-text", value: ref + "\n" + "log ".repeat(5000) },
        },
      ],
    },
    user,
  ]
  const overlay = createPruneOverlay()
  overlay.beginTurn(user)
  overlay.project(history)
  return { ref, history, overlay }
}

test("only previously projected results and old media can be collapsed; keep refs, error status and canonical data", () => {
  const { history, ref, overlay } = sample()
  const initial = structuredClone(history)
  const entries = JSON.parse(overlay.execute({ action: "inspect" }))
  assert.equal(entries.length, 2)
  assert.equal(entries[0].toolName, "bash")
  const result = overlay.execute({
    action: "prune",
    targets: [
      { id: entries[0].id, summary: "tests failed" },
      { id: entries[1].id, summary: "red" },
      { id: "bogus", summary: "ignored" },
    ],
  })
  assert.match(result, /rejected/)
  const sent = overlay.project(history)
  assert.deepEqual(history, initial)
  assert.deepEqual(sent.messages[3]!.content, [
    {
      type: "tool-result",
      toolName: "bash",
      toolCallId: "a",
      output: { type: "error-text", value: ref + "\n[pruned by model] tests failed" },
    },
  ])
  assert.match(JSON.stringify(sent.messages[1]), /original/)
  assert.doesNotMatch(JSON.stringify(sent.messages[1]), /image\/png/)
  assert.equal(sent.messages[4], history[4])
  assert.equal(overlay.accept(sent.version)?.prunedCount, 2)
  assert.equal(overlay.accept(sent.version), undefined)
})

test("a rejected candidate restores only the last accepted projection; stale ids and versions cannot modify a rewind", () => {
  const { history, overlay } = sample()
  const [a, b] = JSON.parse(overlay.execute({ action: "inspect" }))
  overlay.execute({ action: "prune", targets: [{ id: a.id, summary: "ok" }] })
  const sent = overlay.project(history)
  overlay.execute({ action: "prune", targets: [{ id: b.id, summary: "photo" }] })
  assert.equal(overlay.accept(sent.version)?.prunedCount, 1)
  const next = overlay.project(history)
  assert.equal(overlay.revert(sent.version), false)
  assert.equal(overlay.revert(next.version), true)
  assert.deepEqual(overlay.project(history).messages, sent.messages)
  overlay.reset()
  assert.match(
    overlay.execute({
      action: "prune",
      targets: [{ id: a.id, summary: "Contact alice@example.com" }],
    }),
    /rejected/
  )
  assert.deepEqual(overlay.project(history).messages, history)
  assert.match(
    overlay.execute({ action: "prune", targets: [{ id: a.id, summary: "stale" }] }),
    /rejected/
  )
})

test("reject non-shrinking summaries, duplicate targets and malformed or unsafe input", () => {
  const { history, overlay } = sample()
  history.push({
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId: "tiny",
        toolName: "read",
        output: { type: "text", value: "ok" },
      },
    ],
  })
  overlay.project(history)
  const [a, , b] = JSON.parse(overlay.execute({ action: "inspect" }))
  assert.match(
    overlay.execute({ action: "prune", targets: [{ id: b.id, summary: "长".repeat(1200) }] }),
    /rejected/
  )
  assert.match(
    overlay.execute({ action: "prune", targets: [{ id: a.id, summary: "   " }] }),
    /rejected/
  )
  assert.deepEqual(overlay.project(history).messages, history)
  assert.match(
    overlay.execute({
      action: "prune",
      targets: [
        { id: a.id, summary: "ok" },
        { id: a.id, summary: "again" },
      ],
    }),
    /rejected/
  )
})
