import type { ChatStatus } from "@/stores/chat/chat-store"

import { deriveConversationAttention, NO_CONVERSATION_ATTENTION } from "./conversation-attention"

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
