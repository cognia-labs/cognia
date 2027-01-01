import type { UIMessage } from "ai"

import { PET_DELIVERY_METADATA_KEY } from "@/lib/chat/pet-turns"
import { activeReplyIndex, isTranscriptMarker } from "./active-reply"

const row = (id: string, role: UIMessage["role"], extra: object = {}): UIMessage => ({
  id,
  role,
  parts: [{ type: "text", text: id }],
  ...extra,
})
const notice = (type: string) => row(type, "system", { parts: [{ type }] as never })
const steer = (id: string) =>
  row(id, "user", { metadata: { steer: { entryId: id, state: "accepted" } } })
const delivery = row("d1", "assistant", {
  metadata: {
    [PET_DELIVERY_METADATA_KEY]: { text: "hi", source: { kind: "plugin", id: "p", name: "P" } },
  },
})

describe("activeReplyIndex", () => {
  const asked = row("u1", "user")
  const reply = row("a1", "assistant")

  it.each(["streaming", "awaiting_approval"])("is the reply while the run is %s", (status) => {
    expect(activeReplyIndex([asked, reply], status)).toBe(1)
  })

  it.each(["idle", "error", "loading"])("is nothing while the run is %s", (status) => {
    expect(activeReplyIndex([asked, reply], status)).toBe(-1)
  })

  it("looks past what landed below the reply", () => {
    const rows = [
      asked,
      reply,
      steer("s1"),
      notice("session-notice"),
      notice("hook-notice"),
      delivery,
    ]
    expect(activeReplyIndex(rows, "streaming")).toBe(1)
  })

  it("is nothing before the reply's first row", () => {
    expect(activeReplyIndex([asked, reply, row("u2", "user")], "streaming")).toBe(-1)
    expect(activeReplyIndex([], "streaming")).toBe(-1)
  })
})

describe("isTranscriptMarker", () => {
  it("is for rows nobody sent", () => {
    expect(
      [notice("session-notice"), notice("hook-notice"), delivery].every(isTranscriptMarker)
    ).toBe(true)
    expect([row("u1", "user"), row("a1", "assistant")].some(isTranscriptMarker)).toBe(false)
  })
})
