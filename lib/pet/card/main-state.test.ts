import type { UIMessage } from "ai"
import type { PendingApproval } from "@cognia/agent-config-types"

import {
  petCardApprovalsOf,
  petCardLiveTailOf,
  petCardStateOf,
  samePetCardApprovals,
  samePetCardState,
  type PetCardSliceView,
} from "./main-state"

const slice = (overrides: Partial<PetCardSliceView> = {}): PetCardSliceView => ({
  status: "idle",
  errorMessage: null,
  pendingApprovals: [],
  steerQueue: [],
  messages: [],
  ...overrides,
})

describe("petCardStateOf", () => {
  it("reads the slice and the unread pointer", () => {
    expect(
      petCardStateOf({
        conversationId: "c",
        slice: slice({ status: "streaming", steerQueue: [{ id: "q", text: "and then?" }] }),
        unread: { unreadCount: 2, updatedAt: 40, lastReadAt: 10 },
        revision: 7,
      })
    ).toEqual({
      conversationId: "c",
      status: "running",
      errorMessage: null,
      queued: [{ id: "q", text: "and then?" }],
      unread: { count: 2, readThrough: 40 },
      revision: 7,
    })
  })

  it("carries the error only while the turn failed, and defaults without rows", () => {
    expect(
      petCardStateOf({
        conversationId: "c",
        slice: slice({ status: "error", errorMessage: "quota" }),
        unread: undefined,
        revision: 0,
      })
    ).toMatchObject({
      status: "error",
      errorMessage: "quota",
      unread: { count: 0, readThrough: 0 },
    })
    expect(
      petCardStateOf({
        conversationId: "c",
        slice: slice({ status: "idle", errorMessage: "stale" }),
        unread: { lastReadAt: 9 },
        revision: 0,
      })
    ).toMatchObject({ errorMessage: null, unread: { readThrough: 9 } })
    expect(
      petCardStateOf({ conversationId: "c", slice: undefined, unread: undefined, revision: 0 })
        .status
    ).toBe("idle")
  })
})

describe("petCardLiveTailOf", () => {
  const messages: UIMessage[] = [
    { id: "u0", role: "user", parts: [] },
    { id: "a0", role: "assistant", parts: [] },
  ]
  it("is the running turn while one runs, and nothing otherwise", () => {
    expect(petCardLiveTailOf(slice({ status: "streaming", messages })).map((m) => m.id)).toEqual([
      "u0",
      "a0",
    ])
    expect(petCardLiveTailOf(slice({ status: "awaiting_approval", messages }))).toHaveLength(2)
    expect(petCardLiveTailOf(slice({ status: "idle", messages }))).toEqual([])
    expect(petCardLiveTailOf(undefined)).toEqual([])
  })
})

describe("comparisons", () => {
  const ask = (requestId: string, status?: PendingApproval["status"]) =>
    ({ requestId, sessionId: "c", ...(status ? { status } : {}) }) as PendingApproval

  it("tells approval lists apart by id and status", () => {
    expect(petCardApprovalsOf(slice({ pendingApprovals: [ask("a")] }))).toEqual([ask("a")])
    expect(samePetCardApprovals([ask("a")], [ask("a")])).toBe(true)
    expect(samePetCardApprovals([ask("a")], [ask("a", "interrupted")])).toBe(false)
    expect(samePetCardApprovals([ask("a")], [])).toBe(false)
  })

  it("tells states apart field by field", () => {
    const base = petCardStateOf({
      conversationId: "c",
      slice: slice(),
      unread: undefined,
      revision: 1,
    })
    expect(samePetCardState(base, { ...base })).toBe(true)
    expect(samePetCardState(base, { ...base, revision: 2 })).toBe(false)
    expect(samePetCardState(base, { ...base, queued: [{ id: "q", text: "x" }] })).toBe(false)
    expect(samePetCardState(null, base)).toBe(false)
    expect(samePetCardState(null, null)).toBe(true)
  })
})
