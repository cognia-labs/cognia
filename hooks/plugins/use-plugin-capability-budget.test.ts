/** @jest-environment jsdom */

const getPluginCapabilityBudget = jest.fn()
const setPluginToolEnabled = jest.fn()
const overrideListeners = new Set<(pluginId: string) => void>()
const storeState: { plugins: Record<string, { status?: string; tools?: unknown[] }> } = {
  plugins: {},
}

jest.mock("@/lib/plugin/core/plugin-capability-budget", () => ({
  getPluginCapabilityBudget: (...args: unknown[]) => getPluginCapabilityBudget(...args),
  setPluginToolEnabled: (...args: unknown[]) => setPluginToolEnabled(...args),
}))
jest.mock("@/lib/plugin/core/plugin-user-overrides", () => ({
  subscribePluginUserOverrides: (listener: (pluginId: string) => void) => {
    overrideListeners.add(listener)
    return () => overrideListeners.delete(listener)
  },
}))
jest.mock("@/stores/plugin-runtime", () => ({
  usePluginStore: (selector: (state: typeof storeState) => unknown) => selector(storeState),
}))

import { act, renderHook, waitFor } from "@testing-library/react"

import { usePluginCapabilityBudget } from "./use-plugin-capability-budget"

function budget(enabled: boolean) {
  const tool = {
    name: "search",
    description: "d",
    inputSchema: {},
    enabled,
    estimatedTokens: 10,
    registered: true,
  }
  return { tools: [tool], enabledTokens: enabled ? 10 : 0, totalTokens: 10 }
}

beforeEach(() => {
  jest.clearAllMocks()
  overrideListeners.clear()
  storeState.plugins = { p: { status: "enabled", tools: [] } }
})

describe("usePluginCapabilityBudget", () => {
  it("loads the budget", async () => {
    getPluginCapabilityBudget.mockResolvedValue(budget(true))
    const { result } = renderHook(() => usePluginCapabilityBudget("p"))
    expect(result.current.loading).toBe(true)
    await waitFor(() => expect(result.current.budget).toEqual(budget(true)))
    expect(result.current.loading).toBe(false)
  })

  it("reloads when the plugin's tools or status change, or its overrides change", async () => {
    getPluginCapabilityBudget.mockResolvedValue(budget(true))
    const { rerender } = renderHook(() => usePluginCapabilityBudget("p"))
    await waitFor(() => expect(getPluginCapabilityBudget).toHaveBeenCalledTimes(1))
    storeState.plugins = { p: { status: "enabled", tools: [{ name: "search" }] } }
    rerender()
    await waitFor(() => expect(getPluginCapabilityBudget).toHaveBeenCalledTimes(2))
    await act(async () => {
      for (const listener of overrideListeners) listener("other")
    })
    expect(getPluginCapabilityBudget).toHaveBeenCalledTimes(2)
    await act(async () => {
      for (const listener of overrideListeners) listener("p")
    })
    await waitFor(() => expect(getPluginCapabilityBudget).toHaveBeenCalledTimes(3))
  })

  it("switches a tool and shows the new budget, marking it pending meanwhile", async () => {
    getPluginCapabilityBudget.mockResolvedValue(budget(true))
    let finish: ((value: unknown) => void) | undefined
    setPluginToolEnabled.mockImplementation(() => new Promise((resolve) => (finish = resolve)))
    const { result } = renderHook(() => usePluginCapabilityBudget("p"))
    await waitFor(() => expect(result.current.budget).not.toBeNull())
    let pending: Promise<unknown> | undefined
    act(() => {
      pending = result.current.setToolEnabled("search", false)
    })
    expect(result.current.pendingTools).toEqual(["search"])
    await act(async () => {
      finish?.(budget(false))
      await pending
    })
    expect(setPluginToolEnabled).toHaveBeenCalledWith("p", "search", false)
    expect(result.current.budget).toEqual(budget(false))
    expect(result.current.pendingTools).toEqual([])
  })

  it("rejects a refused switch and clears its pending mark", async () => {
    getPluginCapabilityBudget.mockResolvedValue(budget(true))
    const refusal = new Error("unknown-tool")
    setPluginToolEnabled.mockRejectedValue(refusal)
    const { result } = renderHook(() => usePluginCapabilityBudget("p"))
    await waitFor(() => expect(result.current.budget).not.toBeNull())
    await act(async () => {
      await expect(result.current.setToolEnabled("nope", false)).rejects.toBe(refusal)
    })
    expect(result.current.pendingTools).toEqual([])
    expect(result.current.budget).toEqual(budget(true))
  })

  it("reports a failed load and is idle without a plugin", async () => {
    const failure = new Error("not-installed")
    getPluginCapabilityBudget.mockRejectedValue(failure)
    const { result, rerender } = renderHook(({ id }) => usePluginCapabilityBudget(id), {
      initialProps: { id: "p" as string | null },
    })
    await waitFor(() => expect(result.current.error).toBe(failure))
    expect(result.current.loading).toBe(false)
    rerender({ id: null })
    await waitFor(() => expect(result.current.error).toBeNull())
    expect(result.current.budget).toBeNull()
    expect(result.current.loading).toBe(false)
    await expect(result.current.setToolEnabled("x", true)).rejects.toThrow("no plugin")
  })
})
