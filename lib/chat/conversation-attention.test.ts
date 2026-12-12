import type { ChatStatus } from "@/stores/chat/chat-store"

import {
  conversationAttentionCandidates,
  conversationRowAttention,
  deriveConversationAttention,
  NO_CONVERSATION_ATTENTION,
} from "./conversation-attention"

const status = (entries: Record<string, ChatStatus>) => new Map(Object.entries(entries))

describe("deriveConversationAttention", () => {
  it("collects every waiting signal with its reasons in a fixed order", () => {
    const attention = deriveConversationAttention({
      approvals: ["a", "both"],
      questions: ["q", "both"],
      elicitations: ["e"],
      runStatus: status({ err: "error", both: "error" }),
    })
    expect(Object.fromEntries(attention.needsYou)).toEqual({
      a: ["approval"],
      both: ["approval", "question", "error"],
      q: ["question"],
      e: ["elicitation"],
      err: ["error"],
    })
  })

  it("puts a streaming turn in Working only while it needs nothing from the person", () => {
    const attention = deriveConversationAttention({
      approvals: [],
      questions: ["asking"],
      elicitations: [],
      runStatus: status({ run: "streaming", asking: "streaming", waiting: "awaiting_approval" }),
    })
    expect([...attention.working]).toEqual(["run"])
    expect(attention.needsYou.has("asking")).toBe(true)
    expect(attention.working.has("asking")).toBe(false)
  })

  it("leaves idle and approval-status-only conversations out of the band", () => {
    const attention = deriveConversationAttention({
      approvals: [],
      questions: [],
      elicitations: [],
      runStatus: status({ idle: "idle", waiting: "awaiting_approval" }),
    })
    expect(attention).toBe(NO_CONVERSATION_ATTENTION)
  })

  it("returns the shared empty value when nothing waits or runs", () => {
    expect(
      deriveConversationAttention({
        approvals: [],
        questions: [],
        elicitations: [],
        runStatus: new Map(),
      })
    ).toBe(NO_CONVERSATION_ATTENTION)
  })
})

describe("the person's attention state (ADR-0270 §4)", () => {
  const base = {
    approvals: ["approve"],
    questions: [] as string[],
    elicitations: [] as string[],
    runStatus: status({ broken: "error", run: "streaming" }),
  }

  it("keeps a handled error out until a later one begins", () => {
    const handled = deriveConversationAttention({
      ...base,
      errorAt: new Map([["broken", 100]]),
      states: new Map([["broken", { errorsHandledThrough: 100 }]]),
      now: 0,
    })
    expect(handled.needsYou.has("broken")).toBe(false)
    const failedAgain = deriveConversationAttention({
      ...base,
      errorAt: new Map([["broken", 101]]),
      states: new Map([["broken", { errorsHandledThrough: 100 }]]),
      now: 0,
    })
    expect(failedAgain.needsYou.get("broken")).toEqual(["error"])
  })

  it("never clears an approval or a question with the handled mark", () => {
    const attention = deriveConversationAttention({
      ...base,
      runStatus: status({ approve: "error" }),
      errorAt: new Map([["approve", 5]]),
      states: new Map([["approve", { errorsHandledThrough: 9 }]]),
    })
    expect(attention.needsYou.get("approve")).toEqual(["approval"])
  })

  it("holds any row out while snoozed and says when to look again", () => {
    const attention = deriveConversationAttention({
      ...base,
      states: new Map([
        ["approve", { snoozedUntil: 500 }],
        ["run", { snoozedUntil: 300 }],
        ["broken", { snoozedUntil: 50 }],
      ]),
      now: 100,
    })
    expect([...attention.needsYou.keys()]).toEqual(["broken"])
    expect(attention.working.size).toBe(0)
    expect([...attention.snoozed].sort()).toEqual(["approve", "run"])
    expect(attention.wakeAt).toBe(300)
  })

  it("lets a snooze that ended back in", () => {
    const attention = deriveConversationAttention({
      ...base,
      states: new Map([["approve", { snoozedUntil: 100 }]]),
      now: 100,
    })
    expect(attention.needsYou.has("approve")).toBe(true)
    expect(attention.snoozed.size).toBe(0)
    expect(attention.wakeAt).toBeNull()
  })

  it("names every conversation a signal points at, once and sorted", () => {
    expect(
      conversationAttentionCandidates({
        approvals: ["b"],
        questions: ["a", "b"],
        elicitations: ["c"],
        runStatus: status({ d: "streaming", e: "error", f: "idle", g: "awaiting_approval" }),
      })
    ).toEqual(["a", "b", "c", "d", "e"])
  })

  it("gives each band row a shared part for its menu", () => {
    const attention = deriveConversationAttention({
      ...base,
      states: new Map([["run", { snoozedUntil: 900 }]]),
      now: 0,
    })
    const rows = conversationRowAttention(attention)
    expect(rows.get("approve")).toEqual({ errored: false, snoozed: false })
    expect(rows.get("broken")).toEqual({ errored: true, snoozed: false })
    expect(rows.get("run")).toEqual({ errored: false, snoozed: true })
    expect(rows.has("elsewhere")).toBe(false)
    // Shared values, so a memoized row compares them by identity.
    expect(conversationRowAttention(attention).get("broken")).toBe(rows.get("broken"))
  })
})
