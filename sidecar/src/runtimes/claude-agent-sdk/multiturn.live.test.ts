// Live sequential-turns test for the Anthropic dispatch path.
//
// The default chat path is single-turn-per-`query()`: each turn's session is
// retired on `session_ended` (the SDK rebuilds context via `resume`). This test
// drives two turns on one logical session through the REAL sidecar and asserts
// the SECOND turn completes — a fresh upstream request and its own success
// result — without stalling.
//
// Why this matters: `handleSend` + `restartReason` decide, for a `send` on an
// already-known session, whether to push into the live session or tear down and
// restart. A regression there (e.g. pushing a prompt into a session the SDK
// already abandoned) makes turn 2 hang forever — invisible to the pure unit
// tests of `restartReason`, which never cross a real turn boundary.
//
// The CLI persists a local transcript even with a mocked Messages API.
import { test } from "node:test"
import assert from "node:assert/strict"
import {
  startMockAnthropic,
  spawnSidecar,
  assistantText,
} from "../../../test-support/live-harness.ts"

test("anthropic dispatch handles two sequential turns on one session without stalling", async () => {
  // Key each reply on the request CONTENT, not the call index: depending on the
  // claude-code CLI version, auxiliary /v1/messages calls (title generation,
  // model probes, …) can land before/around the main turn, shifting any
  // index-based mapping and streaming the wrong reply into the wrong turn.
  // Turn 2 is matched FIRST because a resumed request may replay turn 1's
  // transcript (so it can contain both prompts); turn 1 can never contain
  // turn 2's prompt.
  const flatMessages = (body: Record<string, unknown>) => JSON.stringify(body?.messages ?? [])
  const isTurn1 = (body: Record<string, unknown>) => flatMessages(body).includes("First question.")
  const isTurn2 = (body: Record<string, unknown>) => flatMessages(body).includes("Second question.")
  const mock = startMockAnthropic({
    replyFor: (body: Record<string, unknown>) => {
      if (isTurn2(body)) return ["second-reply"]
      if (isTurn1(body)) return ["first-reply"]
      // Auxiliary CLI traffic — its response never surfaces as an assistant
      // event, so a neutral reply keeps it out of every assertion below.
      return ["aux-reply"]
    },
  })
  await mock.listen()
  const sidecar = spawnSidecar({ baseUrl: mock.baseUrl })

  try {
    await sidecar.waitFor((m) => m.type === "ready", { timeoutMs: 15_000, label: "ready" })

    // ── Turn 1 ──────────────────────────────────────────────────────────────
    sidecar.send({ type: "send", sessionId: "mt-1", prompt: "First question." })
    const sid = await sidecar.waitFor((m) => m.type === "sdk_session_id", {
      label: "sdk_session_id",
    })
    const assistant1 = await sidecar.waitFor(
      (m) => m.type === "event" && m.event?.type === "assistant",
      { label: "assistant#1" }
    )
    assert.match(assistantText(assistant1), /first-reply/)
    const result1 = await sidecar.waitFor((m) => m.type === "event" && m.event?.type === "result", {
      label: "result#1",
    })
    assert.equal((result1.event as Record<string, unknown>).subtype, "success")
    // Content-matched (not a raw call count): auxiliary CLI calls must not
    // count as "the turn hit the mock".
    assert.ok(mock.messagesCalls.some(isTurn1), "turn 1 hit the mock with its own prompt")

    await sidecar.waitFor((m) => m.type === "session_ended", { label: "turn #1 retired" })
    // Cursor so the turn-2 waits don't re-match turn 1's frames.
    const since = sidecar.mark()
    sidecar.send({
      type: "send",
      sessionId: "mt-1",
      prompt: "Second question.",
      options: { resumeSessionId: sid.sdkSessionId },
    })
    const assistant2 = await sidecar.waitFor(
      (m) => m.type === "event" && m.event?.type === "assistant",
      { label: "assistant#2", sinceIndex: since }
    )
    const result2 = await sidecar.waitFor((m) => m.type === "event" && m.event?.type === "result", {
      label: "result#2",
      sinceIndex: since,
    })

    // Turn 2 genuinely ran: a NEW upstream request + its own assistant + result.
    assert.match(assistantText(assistant2), /second-reply/)
    assert.equal((result2.event as Record<string, unknown>).subtype, "success")
    assert.equal((result2.event as Record<string, unknown>).is_error, false)
    assert.ok(sid.sdkSessionId)
    const next = await sidecar.waitFor((m) => m.type === "sdk_session_id", { sinceIndex: since })
    assert.equal(next.sdkSessionId, sid.sdkSessionId)
    assert.equal((result2.event as Record<string, unknown>).session_id, sid.sdkSessionId)
    const resumed = mock.messagesCalls.find(isTurn2)
    assert.ok(resumed, "turn 2 must make its own upstream request")
    const messages = (resumed.messages as Array<{ role: string; content: unknown }>).filter(
      ({ role }) => role === "assistant" || role === "user"
    )
    assert.deepEqual(
      messages.slice(-3).map(({ role }) => role),
      ["user", "assistant", "user"]
    )
    assert.match(JSON.stringify(messages.at(-3)?.content), /First question\./)
    assert.match(JSON.stringify(messages.at(-2)?.content), /first-reply/)
    assert.match(JSON.stringify(messages.at(-1)?.content), /Second question\./)
  } finally {
    await sidecar.close()
    await mock.close()
  }
})
