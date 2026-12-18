/** @jest-environment jsdom */

const getPluginNetworkAllowlist = jest.fn()
const updatePluginNetworkAllowlist = jest.fn()
const overrideListeners = new Set<(pluginId: string) => void>()

jest.mock("@/lib/plugin/core/plugin-network-allowlist", () => ({
  getPluginNetworkAllowlist: (...args: unknown[]) => getPluginNetworkAllowlist(...args),
  updatePluginNetworkAllowlist: (...args: unknown[]) => updatePluginNetworkAllowlist(...args),
}))
jest.mock("@/lib/plugin/core/plugin-user-overrides", () => ({
  subscribePluginUserOverrides: (listener: (pluginId: string) => void) => {
    overrideListeners.add(listener)
    return () => overrideListeners.delete(listener)
  },
}))

import { act, renderHook, waitFor } from "@testing-library/react"

import { usePluginNetworkAllowlist } from "./use-plugin-network-allowlist"

const view = { declared: ["a.com"], added: [], removed: [], effective: ["a.com"] }
const edited = { declared: ["a.com"], added: ["b.com"], removed: ["a.com"], effective: ["b.com"] }

beforeEach(() => {
  jest.clearAllMocks()
  overrideListeners.clear()
})

describe("usePluginNetworkAllowlist", () => {
  it("loads the allowlist and reloads on this plugin's override changes", async () => {
    getPluginNetworkAllowlist.mockResolvedValueOnce(view).mockResolvedValueOnce(edited)
    const { result } = renderHook(() => usePluginNetworkAllowlist("p"))
    expect(result.current.loading).toBe(true)
    await waitFor(() => expect(result.current.allowlist).toEqual(view))
    await act(async () => {
      for (const listener of overrideListeners) listener("other")
    })
    expect(getPluginNetworkAllowlist).toHaveBeenCalledTimes(1)
    await act(async () => {
      for (const listener of overrideListeners) listener("p")
    })
    await waitFor(() => expect(result.current.allowlist).toEqual(edited))
  })

  it("saves edits and remembers that a reload is needed", async () => {
    getPluginNetworkAllowlist.mockResolvedValue(view)
    updatePluginNetworkAllowlist
      .mockResolvedValueOnce({ ...edited, reloadRequired: true })
      .mockResolvedValueOnce({ ...view, reloadRequired: false })
    const { result } = renderHook(() => usePluginNetworkAllowlist("p"))
    await waitFor(() => expect(result.current.allowlist).toEqual(view))
    await act(async () => {
      await result.current.update({ added: ["b.com"], removed: ["a.com"] })
    })
    expect(updatePluginNetworkAllowlist).toHaveBeenCalledWith("p", {
      added: ["b.com"],
      removed: ["a.com"],
    })
    expect(result.current.allowlist).toEqual(edited)
    expect(result.current.reloadRequired).toBe(true)
    await act(async () => {
      await result.current.update({ added: [], removed: [] })
    })
    // Still pending: the surfaces keep the first edit until the plugin reloads.
    expect(result.current.reloadRequired).toBe(true)
    expect(result.current.saving).toBe(false)
  })

  it("rejects a refused edit and keeps the shown list", async () => {
    getPluginNetworkAllowlist.mockResolvedValue(view)
    const refusal = new Error("invalid-domain")
    updatePluginNetworkAllowlist.mockRejectedValue(refusal)
    const { result } = renderHook(() => usePluginNetworkAllowlist("p"))
    await waitFor(() => expect(result.current.allowlist).toEqual(view))
    await act(async () => {
      await expect(result.current.update({ added: ["*.x"], removed: [] })).rejects.toBe(refusal)
    })
    expect(result.current.allowlist).toEqual(view)
    expect(result.current.saving).toBe(false)
  })

  it("resets when the plugin changes, reports failures and is idle without a plugin", async () => {
    getPluginNetworkAllowlist.mockResolvedValueOnce(view)
    updatePluginNetworkAllowlist.mockResolvedValueOnce({ ...edited, reloadRequired: true })
    const failure = new Error("not-installed")
    const { result, rerender } = renderHook(({ id }) => usePluginNetworkAllowlist(id), {
      initialProps: { id: "p" as string | null },
    })
    await waitFor(() => expect(result.current.allowlist).toEqual(view))
    await act(async () => {
      await result.current.update({ added: ["b.com"], removed: [] })
    })
    getPluginNetworkAllowlist.mockRejectedValueOnce(failure)
    rerender({ id: "q" })
    await waitFor(() => expect(result.current.error).toBe(failure))
    expect(result.current.reloadRequired).toBe(false)
    expect(result.current.allowlist).toBeNull()
    rerender({ id: null })
    await waitFor(() => expect(result.current.error).toBeNull())
    expect(result.current.loading).toBe(false)
    await expect(result.current.update({ added: [], removed: [] })).rejects.toThrow("no plugin")
  })
})
