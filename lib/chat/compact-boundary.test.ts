import type { UIMessage } from "ai"
import { isCompactBoundaryMessage } from "./compact-boundary"

describe("isCompactBoundaryMessage", () => {
  it("matches a system message with a single compact-boundary part", () => {
    const msg = {
      id: "b1",
      role: "system",
      parts: [{ type: "compact-boundary", trigger: "auto", preTokens: 1000, postTokens: 200 }],
    } as unknown as UIMessage
    expect(isCompactBoundaryMessage(msg)).toBe(true)
  })

  it("rejects non-system messages, multi-part messages, and other system parts", () => {
    expect(
      isCompactBoundaryMessage({
        id: "u1",
        role: "assistant",
        parts: [{ type: "compact-boundary" }],
      } as unknown as UIMessage)
    ).toBe(false)
    expect(
      isCompactBoundaryMessage({
        id: "s1",
        role: "system",
        parts: [{ type: "compact-boundary" }, { type: "text", text: "extra" }],
      } as unknown as UIMessage)
    ).toBe(false)
    expect(
      isCompactBoundaryMessage({
        id: "s2",
        role: "system",
        parts: [{ type: "text", text: "hello" }],
      } as unknown as UIMessage)
    ).toBe(false)
  })
})
