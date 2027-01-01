/** @jest-environment jsdom */

import { waitFor } from "@testing-library/react"
import type { UIMessage } from "ai"

import { reconcileSessionRun, type PhantomRunStore } from "@/lib/chat/phantom-run-reconciler"
import { createPhantomRunDeps } from "@/lib/chat/phantom-run-runtime"
import { listMessages, persistMessages } from "@/lib/db/messages"
import { createSession } from "@/lib/db/sessions"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { useChatStore } from "@/stores/chat"
import { buildStreamingReply } from "./chat-perf-fixtures"
import { playTurn, scriptTurn, type ReplayStep } from "./replay-turn"

const SESSION = "replayed"

const engineEvents = (steps: readonly ReplayStep[]) =>
  steps.flatMap(({ frame }) =>
    frame.type === "event" ? [frame.event as unknown as Record<string, never>] : []
  )

describe("scriptTurn", () => {
  const text = buildStreamingReply(2_000)

  it("is the same script every time", () => {
    const input = { sessionId: SESSION, turnId: "turn", text, toolCalls: 9 }
    expect(scriptTurn(input)).toEqual(scriptTurn(input))
  })

  it("sends the reply once as deltas and once whole, in order and never splitting a character", () => {
    const { steps, replies } = scriptTurn({ sessionId: SESSION, turnId: "turn", text })
    const deltas = engineEvents(steps).flatMap((event) => {
      const delta = (event as { event?: { delta?: { type: string; text: string } } }).event?.delta
      return delta?.type === "text_delta" ? [delta.text] : []
    })
    expect(deltas.join("")).toBe(text)
    expect(deltas.every((delta) => delta === delta.toWellFormed())).toBe(true)
    expect(replies).toEqual([{ id: "turn-0", text }])
    // One token is one unit of time, and nothing arrives before its turn.
    expect(steps.at(-1)!.at).toBe(deltas.length)
    expect(steps.every((step, index) => index === 0 || step.at >= steps[index - 1]!.at)).toBe(true)
  })

  it("cuts the reply around its calls, asks before a change and answers every call", () => {
    const { steps, replies } = scriptTurn({
      sessionId: SESSION,
      turnId: "turn",
      text,
      toolCalls: 9,
      toolOutputLines: 30,
    })
    expect(replies).toHaveLength(10)
    // More calls than paragraphs: some messages only call a tool, and none is dropped.
    expect(replies.flatMap((reply) => reply.text || []).join("\n\n")).toBe(text)
    expect(replies.at(-1)!.text).not.toBe("")
    const results = engineEvents(steps).filter((event) => event.type === "user")
    expect(results).toHaveLength(9)
    const asked = steps.flatMap(({ frame }) =>
      frame.type === "permission_request" ? [frame.toolName] : []
    )
    expect(asked).toEqual(["Edit", "Bash"])
    expect(steps.filter(({ frame }) => frame.type === "answer")).toHaveLength(2)
  })
})

describe("playTurn", () => {
  const fixture = createDbTestFixture()
  beforeAll(fixture.initialize)
  beforeEach(fixture.restore)
  afterAll(fixture.dispose)

  const history = [
    { id: "q", role: "user", parts: [{ type: "text", text: "hi" }], metadata: { createdAt: 1 } },
    {
      id: "a",
      role: "assistant",
      parts: [{ type: "text", text: "yo" }],
      metadata: { createdAt: 2 },
    },
  ] as UIMessage[]

  async function open() {
    const { id } = await createSession({ title: "Replayed" })
    await persistMessages(id, history)
    useChatStore.getState().clear()
    useChatStore.getState().setActiveSession(id)
    useChatStore.getState().replaceSessionMessages(id, history)
    return id
  }
  const assistantTexts = (messages: readonly UIMessage[]) =>
    messages
      .filter((message) => message.role === "assistant")
      .map((message) =>
        message.parts.map((part) => (part.type === "text" ? part.text : "")).join("")
      )

  it("lands the reply unchanged on screen and on disk, at most one commit a frame", async () => {
    const sessionId = await open()
    const script = scriptTurn({
      sessionId,
      turnId: "turn",
      text: buildStreamingReply(3_000),
    })
    const result = await playTurn(sessionId, script, 4_000)

    expect(result.landed).toEqual(script.replies)
    expect(assistantTexts(await listMessages(sessionId))).toEqual(["yo", script.replies[0]!.text])
    expect(useChatStore.getState().sessions[sessionId]?.status).toBe("idle")
    expect(result.storeCommits).toBeGreaterThan(1)
    expect(result.maxStoreCommitsPerFrame).toBe(1)
    // Coalesced: many tokens arrive between two frames.
    expect(result.storeCommits).toBeLessThan(result.events / 2)
  })

  it("runs tools on the way, waits for an answer and keeps every result", async () => {
    const sessionId = await open()
    const script = scriptTurn({
      sessionId,
      turnId: "turn",
      text: buildStreamingReply(3_000),
      toolCalls: 9,
      toolOutputLines: 30,
    })
    const statuses: string[] = []
    const unsubscribe = useChatStore.subscribe((state) => {
      const status = state.sessions[sessionId]?.status
      if (status && statuses.at(-1) !== status) statuses.push(status)
    })
    const result = await playTurn(sessionId, script, 4_000).finally(unsubscribe)

    expect(statuses).toEqual([
      "idle",
      "streaming",
      "awaiting_approval",
      "streaming",
      "awaiting_approval",
      "streaming",
      "idle",
    ])
    expect(result.landed).toEqual(script.replies)
    const stored = await listMessages(sessionId)
    expect(assistantTexts(stored).slice(1)).toEqual(script.replies.map((reply) => reply.text))
    const calls = stored.flatMap((message) =>
      message.parts.filter((part) => part.type.startsWith("tool-"))
    ) as Array<{ type: string; state: string }>
    expect(calls).toHaveLength(9)
    expect(calls.map((call) => call.state)).toEqual([
      ...Array.from({ length: 8 }, () => "output-available"),
      "output-error",
    ])
  })

  it("is a turn the app finds running, until it has ended", async () => {
    const sessionId = await open()
    const script = scriptTurn({ sessionId, turnId: "turn", text: buildStreamingReply(400) })
    const played = playTurn(sessionId, script, 400)
    await waitFor(() =>
      expect(useChatStore.getState().sessions[sessionId]?.status).toBe("streaming")
    )
    const deps = await createPhantomRunDeps()
    const store = useChatStore as unknown as PhantomRunStore
    await expect(reconcileSessionRun(sessionId, deps, store)).resolves.toBe("live")
    expect((await played).landed).toEqual(script.replies)
    expect(deps.hasLocalRunHandle(sessionId)).toBe(false)
  })

  it("refuses a conversation that has not loaded", async () => {
    useChatStore.getState().clear()
    const script = scriptTurn({ sessionId: "closed", turnId: "turn", text: "hello" })
    await expect(playTurn("closed", script, 100)).rejects.toThrow("no loaded messages")
  })
})
