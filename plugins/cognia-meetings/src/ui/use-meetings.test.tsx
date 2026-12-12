/**
 * @jest-environment jsdom
 */
import { act, renderHook, waitFor } from "@testing-library/react"
import type { BotConnectionSummary } from "../feishu-connection"
import type { MeetingRuntime } from "../runtime"
import { useFeishuBotConnections } from "./use-meetings"

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const connection = (ref: string) => ({ ref, status: "connected" }) as BotConnectionSummary

function fakeRuntime(...reads: Promise<BotConnectionSummary[]>[]) {
  const listBotConnections = jest.fn<Promise<BotConnectionSummary[]>, []>()
  for (const read of reads) listBotConnections.mockReturnValueOnce(read)
  return { runtime: { listBotConnections } as unknown as MeetingRuntime, listBotConnections }
}

describe("useFeishuBotConnections", () => {
  it("is empty and idle without a runtime", () => {
    const { result } = renderHook(() => useFeishuBotConnections(null))
    expect(result.current).toMatchObject({ connections: [], loading: false, error: null })
  })

  it("loads until the runtime's first read settles", async () => {
    const read = deferred<BotConnectionSummary[]>()
    const { runtime } = fakeRuntime(read.promise)
    const { result } = renderHook(() => useFeishuBotConnections(runtime))
    expect(result.current).toMatchObject({ connections: [], loading: true, error: null })

    await act(async () => read.resolve([connection("bot-a")]))
    expect(result.current).toMatchObject({
      connections: [connection("bot-a")],
      loading: false,
      error: null,
    })
  })

  it("keeps the listed connections when a refresh fails and reports the error", async () => {
    const { runtime } = fakeRuntime(
      Promise.resolve([connection("bot-a")]),
      Promise.reject(new Error("auth expired"))
    )
    const { result } = renderHook(() => useFeishuBotConnections(runtime))
    await waitFor(() => expect(result.current.connections).toEqual([connection("bot-a")]))

    await act(() => result.current.refresh())
    expect(result.current).toMatchObject({
      connections: [connection("bot-a")],
      loading: false,
      error: "auth expired",
    })
  })

  it("drops a read for a runtime that is no longer active", async () => {
    const stale = deferred<BotConnectionSummary[]>()
    const first = fakeRuntime(stale.promise)
    const second = fakeRuntime(Promise.resolve([connection("bot-b")]))
    const { result, rerender } = renderHook(({ runtime }) => useFeishuBotConnections(runtime), {
      initialProps: { runtime: first.runtime },
    })

    rerender({ runtime: second.runtime })
    await waitFor(() => expect(result.current.connections).toEqual([connection("bot-b")]))

    await act(async () => stale.resolve([connection("bot-a")]))
    expect(result.current).toMatchObject({ connections: [connection("bot-b")], loading: false })
  })
})
