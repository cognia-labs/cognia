import { renderHook } from "@testing-library/react"
import type { UIMessage } from "ai"
import type { TranscriptTimelineItem } from "@cognia/agent-config-types"

import { useTranscriptTail } from "./use-transcript-tail"

const user = (id: string, metadata: Record<string, unknown> = {}): UIMessage => ({
  id,
  role: "user",
  parts: [{ type: "text", text: id }],
  metadata,
})
const answer = (id: string, providerId = "external"): UIMessage => ({
  id,
  role: "assistant",
  parts: [{ type: "text", text: id }],
  metadata: { run: { providerId } },
})
const turn = (question: string, replyId?: string): TranscriptTimelineItem => ({
  kind: "completed-turn",
  itemKey: `turn:${question}`,
  turnKey: `turn:${question}`,
  revision: 1,
  detailRevision: 1,
  status: "completed",
  userMessages: [{ id: question, role: "user", text: question, createdAt: 1 }],
  ...(replyId
    ? { finalResponse: { id: replyId, role: "assistant", text: replyId, createdAt: 2 } }
    : {}),
  collapsed: { exists: false, messageCount: 1, trailingCount: 0, mediaCount: 0 },
  startedAt: 1,
})

type Input = Parameters<typeof useTranscriptTail>[0]
const view = (initial: Partial<Input>) => {
  let input: Input = { items: [], loaded: true, messages: [], active: false, ...initial }
  const hook = renderHook((props: Input) => useTranscriptTail(props), { initialProps: input })
  return {
    ids: () => hook.result.current.map((message) => message.id),
    update: (next: Partial<Input>) => {
      input = { ...input, ...next }
      hook.rerender(input)
      return hook.result.current.map((message) => message.id)
    },
  }
}

const HOST_LANE = {
  continuationRuntime: { kind: "host", configId: "c", revision: "r", lifecycleGeneration: 1 },
}
const FAILED = { ...HOST_LANE, turnAdmission: { state: "failed", code: "x", at: 1 } }

it("draws the running turn and nothing of the ones before it", () => {
  const messages = [user("q1"), answer("a1"), user("q2"), answer("a2")]

  expect(view({ messages, active: true }).ids()).toEqual(["q2", "a2"])
})

it("draws an external agent's finished turn until the timeline has its reply", () => {
  const shown = view({ messages: [user("q1"), answer("a1")], active: true })

  expect(shown.update({ active: false })).toEqual(["q1", "a1"])
  expect(shown.update({ items: [turn("q1")] })).toEqual(["q1", "a1"])
  expect(shown.update({ items: [turn("q1", "a1")] })).toEqual([])
})

it("does not bring a turn back that was deleted after the timeline had it", () => {
  const shown = view({ messages: [user("q1"), answer("a1")], active: true })
  shown.update({ active: false, items: [turn("q1", "a1")] })

  expect(shown.update({ items: [] })).toEqual([])
})

it("leaves a turn that this view never saw running to the timeline", () => {
  expect(view({ messages: [user("q1"), answer("a1")] }).ids()).toEqual([])
})

it("leaves the turns the Host runs to the timeline", () => {
  const shown = view({ messages: [user("q1"), answer("a1", "anthropic")], active: true })

  expect(shown.update({ active: false })).toEqual([])
})

it("draws a turn that failed or whose end nobody knows, also after a reload", () => {
  expect(view({ messages: [user("q1", FAILED)] }).ids()).toEqual(["q1"])
  expect(
    view({
      messages: [
        user("q1", {
          ...HOST_LANE,
          turnAdmission: { state: "outcome_unknown", runId: "r", at: 1 },
        }),
        answer("a1"),
      ],
      items: [turn("q1")],
    }).ids()
  ).toEqual(["q1", "a1"])
})

it("does not bring a failed question back once it is deleted", () => {
  const shown = view({ messages: [user("q1", FAILED)], items: [turn("q1")] })
  expect(shown.ids()).toEqual(["q1"])

  expect(shown.update({ items: [] })).toEqual([])
})

it("waits for the timeline before it says what the timeline lacks", () => {
  expect(view({ messages: [user("q1", FAILED)], loaded: false }).ids()).toEqual([])
})

it("draws nothing for a conversation without messages", () => {
  expect(view({ active: true }).ids()).toEqual([])
})
