/**
 * @jest-environment jsdom
 *
 * Unit coverage for the twin worker hooks. Stubs `dexie-react-hooks`, the
 * retrieval runtime and the worker config builder so we can drive the hooks
 * through their gate paths and assert that the BACKGROUND worker — not the
 * panel status hook — is the one that actually spins up a job-worker loop.
 * The config builder itself is covered by `lib/twin/worker-runtime.test.ts`.
 */

import { renderHook, waitFor } from "@testing-library/react"

let twinSettings: unknown
const stopMock = jest.fn()
const startWorkerMock = jest.fn((..._args: unknown[]) => ({ stop: stopMock }))
const buildConfigMock = jest.fn(async (..._args: unknown[]) => ({ kind: "config" }))

jest.mock("dexie-react-hooks", () => ({
  useLiveQuery: <T>(query: () => Promise<T> | T, _deps?: unknown[], initial?: T): T => {
    // The twin row is the first observer; the retrieval row keeps its default.
    const source = String(query)
    return (
      source.includes("observeTwinRuntimeSettings") ? (twinSettings ?? initial) : initial
    ) as T
  },
}))
jest.mock("@/lib/db/twin-runtime-settings", () => ({
  observeTwinRuntimeSettings: () => Promise.resolve({}),
}))
jest.mock("@/lib/retrieval/settings-store", () => ({
  observeRetrievalSettings: () => Promise.resolve({}),
}))
jest.mock("@/lib/retrieval/runtime", () => ({
  buildRetrievalRuntime: jest.fn(async () => ({ settings: {} })),
}))
jest.mock("@/lib/twin/job-worker", () => ({
  startJobWorker: (...args: unknown[]) => startWorkerMock(...args),
}))
jest.mock("@/lib/twin/worker-runtime", () => ({
  ...jest.requireActual("@/lib/twin/worker-runtime"),
  buildTwinWorkerConfig: (...args: unknown[]) => buildConfigMock(...args),
}))

import { DEFAULT_TWIN_RUNTIME_SETTINGS } from "@cognia/plugin-contract/types/twin/index"
import { useBackgroundTwinWorker, useTwinWorkerStatus } from "./use-twin-worker"

const DISTILLING = {
  ...DEFAULT_TWIN_RUNTIME_SETTINGS,
  workerEnabled: true,
  llm: { ...DEFAULT_TWIN_RUNTIME_SETTINGS.llm, apiKey: "llm-key" },
}

beforeEach(() => {
  twinSettings = DISTILLING
  startWorkerMock.mockClear()
  stopMock.mockReset()
  buildConfigMock.mockClear()
})

describe("useBackgroundTwinWorker", () => {
  it("starts an all-twins worker (no twinId scope) and reports distillation on", async () => {
    const { result } = renderHook(() => useBackgroundTwinWorker())
    await waitFor(() => expect(startWorkerMock).toHaveBeenCalledTimes(1))
    expect(result.current).toEqual({ active: true })
    // All-twins: only the config is passed; the twinId scope arg is absent.
    expect(startWorkerMock.mock.calls[0]).toEqual([{ kind: "config" }])
  })

  it("still starts the worker for ingest while distillation is off", async () => {
    twinSettings = { ...DISTILLING, workerEnabled: false }
    const { result } = renderHook(() => useBackgroundTwinWorker())
    await waitFor(() => expect(startWorkerMock).toHaveBeenCalledTimes(1))
    expect(result.current).toEqual({ active: false, reasonKey: "disabled" })
  })

  it("reports an incomplete distill config without blocking ingest", async () => {
    twinSettings = { ...DISTILLING, llm: { ...DISTILLING.llm, apiKey: "" } }
    const { result } = renderHook(() => useBackgroundTwinWorker())
    await waitFor(() => expect(startWorkerMock).toHaveBeenCalledTimes(1))
    expect(result.current).toEqual({ active: false, reasonKey: "incompleteConfig" })
  })

  it("stops the worker on unmount", async () => {
    const { unmount } = renderHook(() => useBackgroundTwinWorker())
    await waitFor(() => expect(startWorkerMock).toHaveBeenCalledTimes(1))
    unmount()
    expect(stopMock).toHaveBeenCalledTimes(1)
  })
})

describe("useTwinWorkerStatus", () => {
  it("never starts a worker — it is status-only", () => {
    const { result } = renderHook(() => useTwinWorkerStatus("twin_alice"))
    expect(result.current.active).toBe(true)
    expect(startWorkerMock).not.toHaveBeenCalled()
  })

  it("returns noTwinSelected when twinId is null", () => {
    const { result } = renderHook(() => useTwinWorkerStatus(null))
    expect(result.current).toEqual({ active: false, reasonKey: "noTwinSelected" })
  })

  it("returns disabled when distillation is off", () => {
    twinSettings = { ...DISTILLING, workerEnabled: false }
    const { result } = renderHook(() => useTwinWorkerStatus("twin_alice"))
    expect(result.current).toEqual({ active: false, reasonKey: "disabled" })
  })

  it("returns incompleteConfig when the distill LLM has no key", () => {
    twinSettings = { ...DISTILLING, llm: { ...DISTILLING.llm, apiKey: "" } }
    const { result } = renderHook(() => useTwinWorkerStatus("twin_alice"))
    expect(result.current).toEqual({ active: false, reasonKey: "incompleteConfig" })
  })
})
