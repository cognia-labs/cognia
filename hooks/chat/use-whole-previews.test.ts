import { act, renderHook, waitFor } from "@testing-library/react"
import type { TranscriptMessagePreview } from "@cognia/agent-config-types"

import {
  useWholePreviews,
  type CompletedTurnItem,
  type WholeMessageReader,
} from "./use-whole-previews"

const cut: TranscriptMessagePreview = {
  id: "u1",
  role: "user",
  text: "the begin",
  createdAt: 1,
  truncated: true,
}
const short: TranscriptMessagePreview = {
  id: "a1",
  role: "assistant",
  text: "short",
  createdAt: 2,
}
const whole = { id: "u1", role: "user" as const, text: "the beginning and the end", createdAt: 1 }
const turn = (detailRevision = 1): CompletedTurnItem => ({
  kind: "completed-turn",
  itemKey: "turn:u1",
  turnKey: "turn:u1",
  revision: 1,
  detailRevision,
  status: "completed",
  startedAt: 1,
  userMessages: [cut],
  finalResponse: short,
  collapsed: { exists: false, messageCount: 2, trailingCount: 0, mediaCount: 0 },
})
const readerWith = (readWholeMessage: jest.Mock): WholeMessageReader => ({
  getWholeMessage: () => undefined,
  readWholeMessage,
})

const previews = [cut, short]

describe("useWholePreviews", () => {
  it("draws the beginning, then the whole message once it arrives", async () => {
    const read = jest.fn(async () => whole)
    const reader = readerWith(read)
    const item = turn()
    const { result } = renderHook(() => useWholePreviews(previews, item, reader))
    expect(result.current.resolve(cut)).toBe(cut)
    expect(result.current.cut.get("u1")).toBe("loading")
    expect(result.current.cut.has("a1")).toBe(false)
    await waitFor(() => expect(result.current.cut.size).toBe(0))
    expect(result.current.resolve(cut)).toBe(whole)
    expect(result.current.resolve(short)).toBe(short)
    expect(read).toHaveBeenCalledTimes(1)
  })

  it("says a read failed and reads again on request", async () => {
    const read = jest.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(whole)
    const reader = readerWith(read)
    const item = turn()
    const { result } = renderHook(() => useWholePreviews(previews, item, reader))
    await waitFor(() => expect(result.current.cut.get("u1")).toBe("failed"))
    act(() => result.current.retry())
    await waitFor(() => expect(result.current.resolve(cut)).toBe(whole))
    expect(read).toHaveBeenCalledTimes(2)
  })

  it("offers no retry when the Host will not send it, or the row has no turn", async () => {
    const reader = readerWith(jest.fn(async () => undefined))
    const item = turn()
    const refused = renderHook(() => useWholePreviews(previews, item, reader))
    await waitFor(() => expect(refused.result.current.cut.get("u1")).toBe("unavailable"))
    const system = renderHook(() => useWholePreviews(previews, null, reader))
    expect(system.result.current.cut.get("u1")).toBe("unavailable")
  })

  it("reads again when the turn was rewritten, never showing the old text for it", async () => {
    const read = jest.fn(async () => whole)
    const reader = readerWith(read)
    const { result, rerender } = renderHook(
      ({ item }) => useWholePreviews(previews, item, reader),
      { initialProps: { item: turn(1) } }
    )
    await waitFor(() => expect(result.current.cut.size).toBe(0))
    rerender({ item: turn(2) })
    expect(result.current.cut.get("u1")).toBe("loading")
    await waitFor(() => expect(result.current.cut.size).toBe(0))
    expect(read).toHaveBeenCalledTimes(2)
  })
})
