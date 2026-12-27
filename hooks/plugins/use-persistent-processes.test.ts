/** @jest-environment jsdom */

import { act, renderHook, waitFor } from "@testing-library/react"

import type { PersistentProcessRecord } from "@/lib/plugin/persistent-processes/client"
import { PersistentProcessError } from "@/lib/plugin/persistent-processes/client"
import { processRecord } from "@/lib/plugin/persistent-processes/test-record"

const mockRefresh = jest.fn<Promise<PersistentProcessRecord[]>, []>()
jest.mock("@/lib/plugin/persistent-processes/store", () => ({
  ...jest.requireActual("@/lib/plugin/persistent-processes/store"),
  refreshPersistentProcesses: () => mockRefresh(),
}))

import { usePersistentProcessStore } from "@/lib/plugin/persistent-processes/store"
import { usePluginStore } from "@/stores/plugin-runtime/plugin-store"
import {
  usePersistentProcess,
  usePersistentProcesses,
  useProcessLabel,
  useProcessReasonText,
} from "./use-persistent-processes"

beforeEach(() => {
  mockRefresh.mockReset().mockResolvedValue([])
  usePersistentProcessStore.setState({ records: {} })
})

describe("usePersistentProcesses", () => {
  it("lists running ones first, then the latest", () => {
    const rows = [
      processRecord({ instanceId: "old", state: "exited", startedAt: 5 }),
      processRecord({ instanceId: "a", startedAt: 1 }),
      processRecord({ instanceId: "b", startedAt: 2 }),
    ]
    usePersistentProcessStore.setState({
      records: Object.fromEntries(rows.map((row) => [row.instanceId, row])),
    })
    const { result } = renderHook(() => usePersistentProcesses())
    expect(result.current.map((row) => row.instanceId)).toEqual(["b", "a", "old"])
    expect(mockRefresh).toHaveBeenCalledTimes(1)
  })
})

describe("usePersistentProcess", () => {
  it("tells a missing instance from one that was not read yet", async () => {
    let answer = (_: PersistentProcessRecord[]) => {}
    mockRefresh.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    const { result } = renderHook(() => usePersistentProcess("i1"))
    expect(result.current).toEqual({ record: undefined, loaded: false })
    await act(async () => answer([]))
    expect(result.current.loaded).toBe(true)
    act(() => usePersistentProcessStore.setState({ records: { i1: processRecord() } }))
    expect(result.current.record?.instanceId).toBe("i1")
  })

  it("does not wait for a Host that fails", async () => {
    mockRefresh.mockRejectedValue(new Error("no"))
    const { result } = renderHook(() => usePersistentProcess("i1"))
    await waitFor(() => expect(result.current.loaded).toBe(true))
  })
})

describe("the texts of a process", () => {
  it("names it in the user's language, or as the Host recorded it", () => {
    const manifest = {
      persistentProcesses: [{ id: "api", label: "API", labelKey: "api" }],
      i18n: { locales: { en: { api: "API server" } } },
    }
    usePluginStore.setState({ plugins: { demo: { manifest } } } as never)
    const name = (id: string) =>
      renderHook(() => useProcessLabel("demo", id, "recorded")).result.current
    expect(name("api")).toBe("API server")
    expect(name("gone")).toBe("recorded")
  })

  it("explains a reason, and otherwise shows the message", () => {
    const { result } = renderHook(() => useProcessReasonText())
    expect(result.current.error(new PersistentProcessError("port_in_use", "4000"))).toBe(
      "Its port is in use by another program."
    )
    expect(result.current.error(new Error("broken"))).toBe("broken")
    // A panel can start through the plugin's tool, whose failure wraps the reason.
    const cause = new PersistentProcessError("limit_reached", "at most 4")
    expect(result.current.error(new Error("tool failed", { cause }))).toBe(
      result.current.reason("limit_reached")
    )
    const fromPython = (text: string) =>
      result.current.error(new Error(`python host: HostCallError: ${text}`))
    expect(fromPython("port_in_use: 4000")).toBe("Its port is in use by another program.")
    expect(fromPython("no_reason: x")).toBe("python host: HostCallError: no_reason: x")
    expect(result.current.error("odd")).toBe("odd")
  })
})
