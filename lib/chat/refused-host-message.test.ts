import {
  refusedHostMessageOf,
  withoutRefusedHostMessages,
  isHostEnqueuePlaceholder,
  refusedHostMessageId,
  refusedHostPlaceholderRows,
} from "./refused-host-message"
import type { TranscriptTimelineItem } from "@cognia/agent-config-types"

const message = {
  role: "user",
  metadata: {
    hostState: {
      optimistic: true,
      refusal: { code: "model_access_unavailable", at: 123 },
      attachmentRefs: [{ name: "notes.txt", mediaType: "text/plain", size: 4 }],
    },
  },
}

it("recognizes a local refused intent and keeps its attachment references", () => {
  expect(refusedHostMessageOf(message)).toEqual({
    code: "model_access_unavailable",
    at: 123,
    attachments: [{ name: "notes.txt", mediaType: "text/plain", size: 4 }],
  })
})

it("keeps content for an uncatalogued Host refusal as well", () => {
  expect(
    refusedHostMessageOf({
      ...message,
      metadata: {
        hostState: {
          ...message.metadata.hostState,
          refusal: { code: "upstream refused this request", at: 123 },
        },
      },
    })?.code
  ).toBe("upstream refused this request")
})

it.each([
  null,
  { ...message, role: "assistant" },
  { ...message, metadata: { hostState: { ...message.metadata.hostState, optimistic: false } } },
  { role: "user", metadata: { hostState: { optimistic: true } } },
  {
    role: "user",
    metadata: { hostState: { optimistic: true, refusal: { code: "", at: 1 } } },
  },
])("does not treat an unconfirmed or canonical row as a refusal: %p", (candidate) => {
  expect(refusedHostMessageOf(candidate)).toBeNull()
})

it.each([-1, NaN, Infinity, "123"])("refuses an invalid refusal timestamp: %p", (at) => {
  expect(
    refusedHostMessageOf({
      ...message,
      metadata: {
        hostState: {
          ...message.metadata.hostState,
          refusal: { code: "org_agent_not_allowed", at },
        },
      },
    })
  ).toBeNull()
})

it("ignores invalid attachment metadata and accepts a text-only refusal", () => {
  const hostState = {
    ...message.metadata.hostState,
    attachmentRefs: [null, { name: 1 }, { name: "bad", mediaType: "text/plain", size: -1 }],
  }
  expect(refusedHostMessageOf({ ...message, metadata: { hostState } })?.attachments).toEqual([])
  expect(
    refusedHostMessageOf({
      ...message,
      metadata: { hostState: { ...hostState, attachmentRefs: undefined } },
    })?.attachments
  ).toEqual([])
})

it("filters refused placeholders without hiding unrelated timeline content", () => {
  const items = [
    { kind: "system", itemKey: "system:1", message: { id: "system" } },
    { kind: "active-turn", itemKey: "active:1", messages: [{ id: "refused" }, { id: "other" }] },
    { kind: "active-turn", itemKey: "active:2", messages: [{ id: "refused" }] },
    { kind: "completed-turn", itemKey: "complete:1", userMessages: [{ id: "refused" }] },
    { kind: "completed-turn", itemKey: "complete:2", userMessages: [{ id: "other" }] },
  ] as TranscriptTimelineItem[]
  expect(withoutRefusedHostMessages(items, new Set())).toBe(items)
  expect(withoutRefusedHostMessages(items, new Set(["refused"]))).toEqual([
    items[0],
    { ...items[1], messages: [{ id: "other" }] },
    items[4],
  ])
})

it("uses a separate local id and distinguishes an enqueue placeholder from runtime confirmation", () => {
  expect(refusedHostMessageId("a1")).toBe("host-state-refused:a1")
  expect(
    isHostEnqueuePlaceholder({ role: "user", metadata: { hostState: { actionId: "a1" } } }, "a1")
  ).toBe(true)
  expect(isHostEnqueuePlaceholder({ role: "user", metadata: {} }, "a1")).toBe(false)
  expect(
    isHostEnqueuePlaceholder(
      { role: "assistant", metadata: { hostState: { actionId: "a1" } } },
      "a1"
    )
  ).toBe(false)
})

describe("refusedHostPlaceholderRows", () => {
  const placeholder = (id: string, actionId: string) => ({
    id,
    role: "user",
    metadata: { hostState: { actionId } },
  })
  const failedCopy = (actionId: string, messageId?: string) => ({
    id: refusedHostMessageId(actionId),
    role: "user",
    metadata: {
      hostState: { actionId, optimistic: true, refusal: { code: "denied", at: 1, messageId } },
    },
  })
  const reply = { id: "r", role: "assistant" }

  it("hides the Host's queued placeholder and keeps the failed copy", () => {
    expect([
      ...refusedHostPlaceholderRows([placeholder("m1", "a1"), reply, failedCopy("a1", "m1")]),
    ]).toEqual([0])
  })

  it("hides the failed copy once a real row holds the original id", () => {
    expect([
      ...refusedHostPlaceholderRows([{ id: "m1", role: "user" }, reply, failedCopy("a1", "m1")]),
    ]).toEqual([2])
  })

  it("keeps every row when nothing was refused, or the original is not here", () => {
    expect(refusedHostPlaceholderRows([placeholder("m1", "a1"), reply]).size).toBe(0)
    expect(refusedHostPlaceholderRows([reply, failedCopy("a1", "gone")]).size).toBe(0)
    expect(refusedHostPlaceholderRows([placeholder("m1", "a1"), failedCopy("a1")]).size).toBe(0)
  })

  it("matches each of several refusals to its own placeholder", () => {
    expect([
      ...refusedHostPlaceholderRows([
        placeholder("m1", "a1"),
        placeholder("m2", "a2"),
        placeholder("m3", "someone-else"),
        failedCopy("a1", "m1"),
        failedCopy("a2", "m2"),
        failedCopy("a3", "m3"),
      ]),
    ]).toEqual([0, 1, 5])
  })

  it("reads each row a fixed number of times, however many were refused", () => {
    const reads = (refused: number) => {
      let count = 0
      const rows = Array.from({ length: 400 }, (_, index) => {
        const row =
          index < refused ? failedCopy(`a${index}`, `m${index}`) : placeholder(`p${index}`, "x")
        return new Proxy(row, {
          get: (target, key) => {
            count += 1
            return Reflect.get(target, key)
          },
        })
      })
      refusedHostPlaceholderRows(rows)
      return count
    }
    expect(reads(200)).toBeLessThan(reads(2) * 4)
  })
})
