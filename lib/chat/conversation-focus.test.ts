/** @jest-environment jsdom */
import { act, renderHook } from "@testing-library/react"
import {
  __resetConversationFocusForTesting,
  canInspectConversationFocus,
  consumePendingConversationFocus,
  inspectConversationFocus,
  registerConversationFocusHandler,
  useCanInspectConversationFocus,
  usePendingConversationFocus,
} from "./conversation-focus"

afterEach(() => {
  __resetConversationFocusForTesting()
})

describe("conversation-focus", () => {
  it("reports unavailable and returns false when no dock host is registered", () => {
    const { result } = renderHook(() => useCanInspectConversationFocus())
    expect(result.current).toBe(false)
    expect(canInspectConversationFocus()).toBe(false)
    expect(inspectConversationFocus("s1", { kind: "tool-call", callId: "c1" })).toBe(false)
  })

  it("routes focus to the latest mounted host and cleans up idempotently on unmount", () => {
    const first = jest.fn()
    const second = jest.fn()
    const { result } = renderHook(() => useCanInspectConversationFocus())

    let disposeFirst: () => void = () => {}
    let disposeSecond: () => void = () => {}
    act(() => {
      disposeFirst = registerConversationFocusHandler(first)
    })
    expect(result.current).toBe(true)

    act(() => {
      disposeSecond = registerConversationFocusHandler(second)
    })

    expect(inspectConversationFocus("s1", { kind: "run-trace", spanId: "sp-1" })).toBe(true)
    expect(second).toHaveBeenCalledWith("s1", { kind: "run-trace", spanId: "sp-1" })
    expect(first).not.toHaveBeenCalled()

    act(() => {
      disposeSecond()
      disposeSecond()
    })
    expect(result.current).toBe(true)
    expect(inspectConversationFocus("s1", { kind: "session-usage" })).toBe(true)
    expect(first).toHaveBeenCalledWith("s1", { kind: "session-usage" })

    act(() => {
      disposeFirst()
    })
    expect(result.current).toBe(false)
  })

  it("tracks and consumes one-shot pending trace/tool focus per session", () => {
    const release = registerConversationFocusHandler(jest.fn())
    try {
      const { result } = renderHook(() => usePendingConversationFocus("s-trace"))
      expect(result.current).toBeNull()

      act(() => {
        inspectConversationFocus("s-trace", { kind: "tool-call", callId: "tc-42" })
      })
      expect(result.current).toEqual({ kind: "tool-call", callId: "tc-42" })

      act(() => {
        consumePendingConversationFocus("s-trace")
      })
      expect(result.current).toBeNull()
    } finally {
      release()
    }
  })
})
