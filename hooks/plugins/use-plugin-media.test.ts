/**
 * @jest-environment jsdom
 */

import type { PluginMediaHandle } from "@/lib/plugin/bridge/plugin-media"

const mockReadPluginMedia = jest.fn()
const mockFetchRemoteMedia = jest.fn()

jest.mock("@/lib/plugin/bridge/plugin-media", () => {
  const actual = jest.requireActual("@/lib/plugin/bridge/plugin-media")
  return {
    ...actual,
    readPluginMedia: (...args: unknown[]) => mockReadPluginMedia(...args),
    fetchRemoteMedia: (...args: unknown[]) => mockFetchRemoteMedia(...args),
  }
})

import { act, renderHook, waitFor } from "@testing-library/react"

import { PluginMediaError } from "@/lib/plugin/bridge/plugin-media"

import { usePluginMedia, type UsePluginMediaOptions } from "./use-plugin-media"

function handle(url: string, mime = "image/png"): PluginMediaHandle & { revoke: jest.Mock } {
  return { url, mime, bytes: 4, revoke: jest.fn() }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const local: UsePluginMediaOptions = {
  pluginId: "demo",
  pluginRoot: "/data/plugins/demo",
  remote: "deferred",
}

describe("usePluginMedia", () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it("is idle without a source and ignores load()", () => {
    const { result } = renderHook(() => usePluginMedia(null, local))
    expect(result.current.status).toBe("idle")
    act(() => result.current.load())
    expect(result.current.status).toBe("idle")
    expect(mockReadPluginMedia).not.toHaveBeenCalled()
  })

  it("uses inline media as-is", () => {
    const { result } = renderHook(() => usePluginMedia(" data:image/png;base64,AAAA ", local))
    expect(result.current).toMatchObject({
      status: "ready",
      url: "data:image/png;base64,AAAA",
      mime: "image/png",
    })
    expect(mockReadPluginMedia).not.toHaveBeenCalled()
  })

  it("reports a source this host will not load as an error", () => {
    const { result } = renderHook(() => usePluginMedia("http://tracker.example/p.gif", local))
    expect(result.current.status).toBe("error")
    expect(result.current.error).toBeInstanceOf(PluginMediaError)
    expect(result.current.error?.code).toBe("invalid_source")
    const first = result.current.error
    act(() => result.current.load())
    expect(result.current.error).toBe(first)
    expect(mockFetchRemoteMedia).not.toHaveBeenCalled()
  })

  it("loads a local source at once, passing the kind its extension implies", async () => {
    const loaded = handle("blob:cognia/1", "video/mp4")
    mockReadPluginMedia.mockResolvedValue(loaded)
    const { result, unmount } = renderHook(() => usePluginMedia("media/intro.mp4", local))
    expect(result.current.status).toBe("loading")
    await waitFor(() => expect(result.current.status).toBe("ready"))
    expect(result.current).toMatchObject({ url: "blob:cognia/1", mime: "video/mp4" })
    expect(mockReadPluginMedia).toHaveBeenCalledWith({
      pluginId: "demo",
      pluginPath: "/data/plugins/demo",
      entry: "media/intro.mp4",
      kind: "video",
    })
    expect(loaded.revoke).not.toHaveBeenCalled()
    unmount()
    expect(loaded.revoke).toHaveBeenCalledTimes(1)
  })

  it("loads a built-in source from its mirror without a kind for an unknown extension", async () => {
    mockReadPluginMedia.mockResolvedValue(handle("/plugins/b/shot.bin", ""))
    const { result } = renderHook(() =>
      usePluginMedia("shots/shot.bin", {
        pluginId: "b",
        pluginRoot: "builtin://b",
        remote: "deferred",
      })
    )
    await waitFor(() => expect(result.current.status).toBe("ready"))
    expect(mockReadPluginMedia).toHaveBeenCalledWith({
      pluginId: "b",
      pluginPath: "builtin://b",
      entry: "shots/shot.bin",
    })
  })

  it("keeps a remote source blocked until load() and then fetches it once", async () => {
    const loaded = handle("blob:cognia/remote")
    mockFetchRemoteMedia.mockResolvedValue(loaded)
    const { result, unmount } = renderHook(() =>
      usePluginMedia("https://cdn.example.com/shot.png", local)
    )
    expect(result.current.status).toBe("blocked")
    expect(mockFetchRemoteMedia).not.toHaveBeenCalled()

    act(() => result.current.load())
    expect(result.current.status).toBe("loading")
    await waitFor(() => expect(result.current.status).toBe("ready"))
    expect(result.current.url).toBe("blob:cognia/remote")
    expect(mockFetchRemoteMedia).toHaveBeenCalledTimes(1)
    expect(mockFetchRemoteMedia).toHaveBeenCalledWith("https://cdn.example.com/shot.png")

    act(() => result.current.load())
    expect(mockFetchRemoteMedia).toHaveBeenCalledTimes(1)
    unmount()
    expect(loaded.revoke).toHaveBeenCalledTimes(1)
  })

  it("fetches a remote source immediately when the caller opts in", async () => {
    mockFetchRemoteMedia.mockResolvedValue(handle("blob:cognia/now"))
    const { result } = renderHook(() =>
      usePluginMedia("https://cdn.example.com/shot.png", { ...local, remote: "load" })
    )
    expect(result.current.status).toBe("loading")
    await waitFor(() => expect(result.current.status).toBe("ready"))
  })

  it("returns to blocked for a new remote source after one was loaded", async () => {
    mockFetchRemoteMedia.mockResolvedValue(handle("blob:cognia/a"))
    const { result, rerender } = renderHook(({ src }) => usePluginMedia(src, local), {
      initialProps: { src: "https://cdn.example.com/a.png" },
    })
    act(() => result.current.load())
    await waitFor(() => expect(result.current.status).toBe("ready"))
    rerender({ src: "https://cdn.example.com/b.png" })
    expect(result.current.status).toBe("blocked")
    expect(result.current.url).toBeUndefined()
  })

  it("revokes the previous URL on source change and a stale result on arrival", async () => {
    const first = handle("blob:cognia/first")
    const slow = deferred<PluginMediaHandle>()
    const third = handle("blob:cognia/third")
    mockReadPluginMedia
      .mockResolvedValueOnce(first)
      .mockReturnValueOnce(slow.promise)
      .mockResolvedValueOnce(third)

    const { result, rerender } = renderHook(({ src }) => usePluginMedia(src, local), {
      initialProps: { src: "shots/1.png" },
    })
    await waitFor(() => expect(result.current.url).toBe("blob:cognia/first"))

    rerender({ src: "shots/2.png" })
    expect(first.revoke).toHaveBeenCalledTimes(1)
    expect(result.current.status).toBe("loading")
    expect(result.current.url).toBeUndefined()

    rerender({ src: "shots/3.png" })
    await waitFor(() => expect(result.current.url).toBe("blob:cognia/third"))

    const stale = handle("blob:cognia/stale")
    await act(async () => {
      slow.resolve(stale)
      await slow.promise
    })
    expect(stale.revoke).toHaveBeenCalledTimes(1)
    expect(result.current.url).toBe("blob:cognia/third")
  })

  it("surfaces a failure and retries it through load()", async () => {
    mockReadPluginMedia
      .mockRejectedValueOnce({ code: "too_large", message: "media exceeds the 8-byte limit" })
      .mockResolvedValueOnce(handle("blob:cognia/retry"))
    const { result } = renderHook(() => usePluginMedia("shots/big.png", local))
    await waitFor(() => expect(result.current.status).toBe("error"))
    expect(result.current.error).toBeInstanceOf(PluginMediaError)
    expect(result.current.error?.code).toBe("too_large")

    act(() => result.current.load())
    expect(result.current.status).toBe("loading")
    await waitFor(() => expect(result.current.status).toBe("ready"))
    expect(result.current.url).toBe("blob:cognia/retry")
    expect(mockReadPluginMedia).toHaveBeenCalledTimes(2)
  })

  it("ignores a failure that lands after the source changed", async () => {
    const slow = deferred<PluginMediaHandle>()
    mockReadPluginMedia
      .mockReturnValueOnce(slow.promise)
      .mockResolvedValueOnce(handle("blob:cognia/next"))
    const { result, rerender } = renderHook(({ src }) => usePluginMedia(src, local), {
      initialProps: { src: "shots/1.png" },
    })
    rerender({ src: "shots/2.png" })
    await waitFor(() => expect(result.current.status).toBe("ready"))
    await act(async () => {
      slow.reject(new Error("late"))
      await slow.promise.catch(() => {})
    })
    expect(result.current.status).toBe("ready")
    expect(result.current.url).toBe("blob:cognia/next")
  })

  it("errors for a plugin path without a plugin id", async () => {
    const { result } = renderHook(() =>
      usePluginMedia("shots/1.png", { pluginRoot: "/data/plugins/demo", remote: "deferred" })
    )
    await waitFor(() => expect(result.current.status).toBe("error"))
    expect(result.current.error?.code).toBe("invalid_source")
    expect(mockReadPluginMedia).not.toHaveBeenCalled()
  })
})
