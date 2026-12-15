/**
 * @jest-environment jsdom
 */

const mockCanUseTauriInvoke = jest.fn(() => false)
const mockLoadPluginIconDataUrl = jest.fn((..._args: unknown[]): Promise<string | null> =>
  Promise.resolve(null)
)
const mockGetCachedPluginIconDataUrl = jest.fn((..._args: unknown[]): string | null => null)
let mockCacheVersion = 0
const mockCacheListeners = new Set<() => void>()

jest.mock("@/lib/native/utils", () => ({
  ...jest.requireActual("@/lib/native/utils"),
  canUseTauriInvoke: () => mockCanUseTauriInvoke(),
}))
jest.mock("@/lib/plugin/bridge/plugin-file-path", () => ({
  loadPluginIconDataUrl: (...args: unknown[]) => mockLoadPluginIconDataUrl(...args),
  getCachedPluginIconDataUrl: (...args: unknown[]) => mockGetCachedPluginIconDataUrl(...args),
  getPluginIconCacheVersion: () => mockCacheVersion,
  subscribePluginIconCache: (listener: () => void) => {
    mockCacheListeners.add(listener)
    return () => mockCacheListeners.delete(listener)
  },
}))

import { act, renderHook, waitFor } from "@testing-library/react"

import { usePluginIconSrc } from "./use-plugin-icon-src"

describe("usePluginIconSrc", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockCanUseTauriInvoke.mockReturnValue(false)
    mockGetCachedPluginIconDataUrl.mockReturnValue(null)
  })

  it("renders a directly loadable icon without touching Tauri", () => {
    const { result } = renderHook(() =>
      usePluginIconSrc({
        kind: "image",
        src: "data:image/png;base64,AA",
        original: "data:image/png;base64,AA",
        transport: "inline",
      })
    )
    expect(result.current).toEqual({ kind: "image", src: "data:image/png;base64,AA" })
  })

  // A `file` transport needs Tauri native reads, which a browser build does
  // not have. Falling back beats rendering a broken image.
  it("falls back for a file icon off the desktop shell", () => {
    const { result } = renderHook(() =>
      usePluginIconSrc({
        kind: "image",
        src: "/plugins/a/icon.png",
        original: "icon.png",
        transport: "file",
        pluginId: "a",
        pluginRoot: "/plugins/a",
        entry: "icon.png",
      })
    )
    expect(result.current).toBeNull()
    expect(mockLoadPluginIconDataUrl).not.toHaveBeenCalled()
  })

  it("loads a contained file icon as a CSP-safe data URL on Tauri", async () => {
    mockCanUseTauriInvoke.mockReturnValue(true)
    mockLoadPluginIconDataUrl.mockResolvedValue("data:image/png;base64,iVBOR")

    const { result } = renderHook(() =>
      usePluginIconSrc({
        kind: "image",
        src: "/plugins/a/assets/icon.png",
        original: "assets/icon.png",
        transport: "file",
        pluginId: "a",
        pluginRoot: "/plugins/a",
        entry: "assets/icon.png",
      })
    )

    await waitFor(() => {
      expect(result.current).toEqual({ kind: "image", src: "data:image/png;base64,iVBOR" })
    })
    expect(mockLoadPluginIconDataUrl).toHaveBeenCalledWith("a", "/plugins/a", "assets/icon.png")

    // Invalidating the icon cache triggers a re-fetch while mounted.
    mockLoadPluginIconDataUrl.mockResolvedValueOnce("data:image/png;base64,UPDATED")
    act(() => {
      mockCacheVersion += 1
      for (const listener of mockCacheListeners) listener()
    })
    await waitFor(() => {
      expect(result.current).toEqual({ kind: "image", src: "data:image/png;base64,UPDATED" })
    })
  })

  it("is null without an icon", () => {
    const { result } = renderHook(() => usePluginIconSrc(undefined))
    expect(result.current).toBeNull()
  })
})
