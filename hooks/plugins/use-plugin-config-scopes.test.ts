/** @jest-environment jsdom */

const getPluginConfigScopes = jest.fn()
const savePluginConfig = jest.fn()
const resetPluginConfigField = jest.fn()
const approvePluginConfigEnvReference = jest.fn()
let liveStamp: string | undefined = "row-1"
const liveQuery = jest.fn()
const projectState = {
  activeProjectId: null as string | null,
  projects: [] as Array<{ id: string; pluginCogsetId?: string }>,
}

jest.mock("@/lib/plugin/cogset/config-scopes", () => ({
  getPluginConfigScopes: (...args: unknown[]) => getPluginConfigScopes(...args),
  savePluginConfig: (...args: unknown[]) => savePluginConfig(...args),
  resetPluginConfigField: (...args: unknown[]) => resetPluginConfigField(...args),
  approvePluginConfigEnvReference: (...args: unknown[]) => approvePluginConfigEnvReference(...args),
}))
jest.mock("dexie-react-hooks", () => ({
  useLiveQuery: (query: () => unknown, deps: unknown[]) => {
    liveQuery(query, deps)
    return liveStamp
  },
}))
jest.mock("@/lib/db/schema", () => ({ getDb: jest.fn() }))
jest.mock("@/stores/project/project-store", () => ({
  useProjectStore: (selector: (state: typeof projectState) => unknown) => selector(projectState),
}))

import { act, renderHook, waitFor } from "@testing-library/react"

import { getDb } from "@/lib/db/schema"

import { usePluginConfigScopes } from "./use-plugin-config-scopes"

function scopes(model: string) {
  return {
    global: { config: { model } },
    workspace: null,
    secretFields: [],
    secretStorage: "keychain",
    environmentReferences: true,
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  liveStamp = "row-1"
  projectState.activeProjectId = null
  projectState.projects = []
})

describe("usePluginConfigScopes", () => {
  it("is idle without a plugin", async () => {
    const { result } = renderHook(() => usePluginConfigScopes(null))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.scopes).toBeNull()
    expect(getPluginConfigScopes).not.toHaveBeenCalled()
    await expect(result.current.save("global", {})).rejects.toThrow("no plugin")
  })

  it("loads the scopes and reloads when the stamp changes", async () => {
    getPluginConfigScopes.mockResolvedValueOnce(scopes("a")).mockResolvedValueOnce(scopes("b"))
    const { result, rerender } = renderHook(() => usePluginConfigScopes("p"))
    expect(result.current.loading).toBe(true)
    await waitFor(() => expect(result.current.scopes?.global.config).toEqual({ model: "a" }))
    expect(result.current.loading).toBe(false)
    liveStamp = "row-2"
    rerender()
    await waitFor(() => expect(result.current.scopes?.global.config).toEqual({ model: "b" }))
    expect(getPluginConfigScopes).toHaveBeenCalledTimes(2)
  })

  it("waits for the first stamp before loading", async () => {
    liveStamp = undefined
    getPluginConfigScopes.mockResolvedValue(scopes("a"))
    const { result, rerender } = renderHook(() => usePluginConfigScopes("p"))
    expect(getPluginConfigScopes).not.toHaveBeenCalled()
    expect(result.current.loading).toBe(true)
    liveStamp = "row-1"
    rerender()
    await waitFor(() => expect(result.current.scopes).not.toBeNull())
  })

  it("reloads when the active workspace changes", async () => {
    getPluginConfigScopes.mockResolvedValue(scopes("a"))
    const { rerender } = renderHook(() => usePluginConfigScopes("p"))
    await waitFor(() => expect(getPluginConfigScopes).toHaveBeenCalledTimes(1))
    projectState.activeProjectId = "proj"
    projectState.projects = [{ id: "proj", pluginCogsetId: "c" }]
    rerender()
    await waitFor(() => expect(getPluginConfigScopes).toHaveBeenCalledTimes(2))
  })

  it("reports a failed load", async () => {
    const failure = new Error("not installed")
    getPluginConfigScopes.mockRejectedValue(failure)
    const { result } = renderHook(() => usePluginConfigScopes("p"))
    await waitFor(() => expect(result.current.error).toBe(failure))
    expect(result.current.scopes).toBeNull()
    expect(result.current.loading).toBe(false)
  })

  it("saves, resets and approves through the scope API and shows the result", async () => {
    getPluginConfigScopes.mockResolvedValue(scopes("a"))
    savePluginConfig.mockResolvedValue(scopes("saved"))
    resetPluginConfigField.mockResolvedValue(scopes("reset"))
    approvePluginConfigEnvReference.mockResolvedValue(scopes("approved"))
    const { result } = renderHook(() => usePluginConfigScopes("p"))
    await waitFor(() => expect(result.current.scopes).not.toBeNull())

    await act(async () => {
      await result.current.save("workspace", { model: "saved" })
    })
    expect(savePluginConfig).toHaveBeenCalledWith("p", "workspace", { model: "saved" })
    expect(result.current.scopes?.global.config).toEqual({ model: "saved" })

    await act(async () => {
      await result.current.resetField("global", ["model"])
    })
    expect(resetPluginConfigField).toHaveBeenCalledWith("p", "global", ["model"])
    expect(result.current.scopes?.global.config).toEqual({ model: "reset" })

    await act(async () => {
      await result.current.approveEnvReference("global", "model")
    })
    expect(approvePluginConfigEnvReference).toHaveBeenCalledWith("p", "global", "model")
    expect(result.current.scopes?.global.config).toEqual({ model: "approved" })
    expect(result.current.saving).toBe(false)
  })

  it("rethrows a refused write and keeps the shown scopes", async () => {
    getPluginConfigScopes.mockResolvedValue(scopes("a"))
    const refusal = new Error("invalid-config")
    savePluginConfig.mockRejectedValue(refusal)
    const { result } = renderHook(() => usePluginConfigScopes("p"))
    await waitFor(() => expect(result.current.scopes).not.toBeNull())
    await act(async () => {
      await expect(result.current.save("global", { model: 1 })).rejects.toBe(refusal)
    })
    expect(result.current.error).toBe(refusal)
    expect(result.current.scopes?.global.config).toEqual({ model: "a" })
    expect(result.current.saving).toBe(false)
  })

  it("ignores a slower earlier load", async () => {
    let resolveFirst: ((value: unknown) => void) | undefined
    getPluginConfigScopes
      .mockImplementationOnce(() => new Promise((resolve) => (resolveFirst = resolve)))
      .mockResolvedValueOnce(scopes("second"))
    const { result } = renderHook(() => usePluginConfigScopes("p"))
    await act(async () => {
      await result.current.refresh()
    })
    expect(result.current.scopes?.global.config).toEqual({ model: "second" })
    await act(async () => {
      resolveFirst?.(scopes("first"))
    })
    expect(result.current.scopes?.global.config).toEqual({ model: "second" })
  })

  it("stamps the plugin row, the cogsets and the applied cogset", async () => {
    getPluginConfigScopes.mockResolvedValue(scopes("a"))
    const db = {
      plugins: { get: jest.fn(async () => ({ updatedAt: 1, config: { a: 1 } })) },
      pluginCogsets: { toArray: jest.fn(async () => [{ id: "c", updatedAt: 2 }]) },
      pluginCogsetState: { get: jest.fn(async () => ({ appliedCogsetId: "c" })) },
    }
    ;(getDb as jest.Mock).mockReturnValue(db)
    const { result } = renderHook(() => usePluginConfigScopes("p"))
    await waitFor(() => expect(result.current.loading).toBe(false))
    const [query] = liveQuery.mock.calls[0] as [() => Promise<string>]
    await expect(query()).resolves.toBe(JSON.stringify([1, { a: 1 }, [["c", 2]], "c"]))
    renderHook(() => usePluginConfigScopes(null))
    const [idle] = liveQuery.mock.calls.at(-1) as [() => Promise<string>]
    await expect(idle()).resolves.toBe("")
  })
})
