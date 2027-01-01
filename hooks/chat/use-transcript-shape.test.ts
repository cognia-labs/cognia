import { renderHook } from "@testing-library/react"
import type { UIMessage } from "ai"

import { useTranscriptShape } from "./use-transcript-shape"

const row = (id: string, role: UIMessage["role"], text: string): UIMessage => ({
  id,
  role,
  parts: [{ type: "text", text }],
})

const hideSecond = () => new Set([1])

describe("useTranscriptShape", () => {
  it("keeps ids and structure across the frames of a streamed reply", () => {
    const asked = row("u1", "user", "hi")
    const { result, rerender } = renderHook(({ messages }) => useTranscriptShape(messages), {
      initialProps: { messages: [asked, row("a1", "assistant", "He")] },
    })
    const first = result.current
    rerender({ messages: [asked, row("a1", "assistant", "Hello")] })
    expect(result.current.messages[1]!.parts).toEqual([{ type: "text", text: "Hello" }])
    expect(result.current.ids).toBe(first.ids)
    expect(result.current.structure).toBe(first.structure)
    rerender({ messages: [asked, row("a1", "assistant", "Hello"), row("u2", "user", "more")] })
    expect(result.current.ids).toEqual(["u1", "a1", "u2"])
    expect(result.current.structure).not.toBe(first.structure)
  })

  it("leaves out the rows the list hides", () => {
    const messages = [row("u1", "user", "a"), row("u2", "user", "b")]
    const { result } = renderHook(() => useTranscriptShape(messages, hideSecond))
    expect(result.current.ids).toEqual(["u1"])
  })
})
