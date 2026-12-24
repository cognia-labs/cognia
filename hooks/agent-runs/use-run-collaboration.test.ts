/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import { act, renderHook, waitFor } from "@testing-library/react"

import type { RunCollaborationSource } from "@/lib/execution/run-collaboration-source"
import { mergeCollaboration, useRunCollaboration, useRunMaterial } from "./use-run-collaboration"

let mockRemote = false
let mockPairing = 0
const mockHostRead = jest.fn()
const mockLocalRead = jest.fn()
const mockLocalMaterial = jest.fn()
jest.mock("./use-run-host", () => ({
  useRunHost: () => ({ remote: mockRemote, target: null, pairing: mockPairing }),
  readRunDetailFromHost: (_target: unknown, request: unknown) => mockHostRead(request),
  isCurrentPairing: (pairing: number) => pairing === mockPairing,
}))
jest.mock("@/lib/execution/run-collaboration-source", () => ({
  readRunCollaboration: (...args: unknown[]) => mockLocalRead(...args),
  readRunMaterial: (...args: unknown[]) => mockLocalMaterial(...args),
}))

const event = (sequence: number) => ({
  kind: "control" as const,
  sequence,
  at: sequence,
  action: "steer",
})

const source = (
  sequences: number[],
  patch: Partial<RunCollaborationSource> = {}
): RunCollaborationSource => ({
  run: {
    id: "run",
    teamId: "team",
    objective: "Fix",
    status: "running",
    tokens: 0,
    createdAt: 0,
    updatedAt: 0,
  },
  events: sequences.map(event),
  cursor: sequences.at(-1) ?? 0,
  complete: true,
  attempts: [],
  instructions: [],
  materials: [],
  omittedMaterials: 0,
  docks: [],
  ...patch,
})

beforeEach(() => {
  mockRemote = false
  mockPairing = 0
  mockHostRead.mockReset()
  mockLocalRead.mockReset()
  mockLocalMaterial.mockReset()
})
afterEach(() => jest.useRealTimers())

describe("mergeCollaboration", () => {
  it("appends only what is new and replaces the rest", () => {
    const known = source([1, 2], { board: { tasks: [], members: [] } })
    const merged = mergeCollaboration(known, {
      ...source([2, 3]),
      run: { ...known.run, status: "completed" },
    })
    expect(merged.events.map(({ sequence }) => sequence)).toEqual([1, 2, 3])
    expect(merged).toMatchObject({ cursor: 3, run: { status: "completed" } })
    expect(merged.board).toEqual({ tasks: [], members: [] })
  })

  it("is the same object when nothing a view shows changed", () => {
    const known = source([1])
    expect(mergeCollaboration(known, source([], { cursor: 5 }))).toBe(known)
  })
})

describe("on the device that ran it", () => {
  it("reads every page before it shows anything", async () => {
    mockLocalRead.mockImplementation(async (_run: string, after: number) =>
      after === 0 ? source([1, 2], { complete: false }) : source([3])
    )
    const { result } = renderHook(() => useRunCollaboration("run"))
    expect(result.current).toEqual({ status: "loading" })
    await waitFor(() => expect(result.current.status).toBe("ready"))
    expect(mockLocalRead).toHaveBeenNthCalledWith(2, "run", 2)
    expect(result.current).toMatchObject({
      source: { events: [{ sequence: 1 }, { sequence: 2 }, { sequence: 3 }] },
    })
    expect(mockHostRead).not.toHaveBeenCalled()
  })

  it("says the record is not here, and never shows one run's record for another", async () => {
    mockLocalRead.mockImplementation(async (run: string) => (run === "a" ? source([1]) : undefined))
    const { result, rerender } = renderHook(({ id }) => useRunCollaboration(id), {
      initialProps: { id: "a" as string | undefined },
    })
    await waitFor(() => expect(result.current.status).toBe("ready"))
    rerender({ id: "b" })
    expect(result.current).toEqual({ status: "loading" })
    await waitFor(() => expect(result.current).toEqual({ status: "absent" }))
    rerender({ id: undefined })
    expect(result.current).toEqual({ status: "absent" })
  })

  it("does not repeat a read whose rows held nothing to show", async () => {
    mockLocalRead
      .mockResolvedValueOnce(source([], { cursor: 7, complete: false }))
      .mockResolvedValueOnce(source([]))
    renderHook(() => useRunCollaboration("run"))
    await waitFor(() => expect(mockLocalRead).toHaveBeenCalledTimes(2))
    expect(mockLocalRead).toHaveBeenLastCalledWith("run", 7)
  })

  it("reports a read that failed", async () => {
    mockLocalRead.mockRejectedValue(new Error("closed"))
    const { result } = renderHook(() => useRunCollaboration("run"))
    await waitFor(() => expect(result.current).toEqual({ status: "failed" }))
  })
})

describe("on a paired device", () => {
  beforeEach(() => {
    mockRemote = true
    jest.useFakeTimers()
  })
  const settle = (ms = 0) => act(() => jest.advanceTimersByTimeAsync(ms))

  it("asks the Host from its cursor on, and keeps what it has when the Host goes away", async () => {
    mockHostRead.mockResolvedValueOnce({ collaboration: source([1]) })
    const { result } = renderHook(() => useRunCollaboration("run"))
    await settle()
    expect(result.current).toMatchObject({ status: "ready" })
    expect(mockHostRead).toHaveBeenLastCalledWith({ runId: "run", collaborationAfter: 0 })

    mockHostRead.mockRejectedValueOnce(new Error("offline"))
    await settle(3_000)
    expect(mockHostRead).toHaveBeenLastCalledWith({ runId: "run", collaborationAfter: 1 })
    expect(result.current).toMatchObject({ status: "stale", source: { events: [{ sequence: 1 }] } })

    mockHostRead.mockResolvedValueOnce({ collaboration: source([]) })
    await settle(3_000)
    expect(result.current).toMatchObject({ status: "ready", source: { events: [{ sequence: 1 }] } })
  })

  it("fetches the rest of a long record without waiting", async () => {
    mockHostRead
      .mockResolvedValueOnce({ collaboration: source([1], { complete: false }) })
      .mockResolvedValueOnce({ collaboration: source([2]) })
    const { result } = renderHook(() => useRunCollaboration("run"))
    await settle()
    await settle(1)
    expect(mockHostRead).toHaveBeenCalledTimes(2)
    expect(result.current).toMatchObject({ source: { cursor: 2 } })
  })

  it("asks less often once the run ended, and not at all while hidden", async () => {
    mockHostRead.mockResolvedValue({
      collaboration: source([1], { run: { ...source([]).run, status: "completed" } }),
    })
    renderHook(() => useRunCollaboration("run"))
    await settle()
    await settle(3_000)
    expect(mockHostRead).toHaveBeenCalledTimes(1)
    const hidden = jest.spyOn(document, "hidden", "get").mockReturnValue(true)
    await settle(60_000)
    expect(mockHostRead).toHaveBeenCalledTimes(1)
    hidden.mockRestore()
    await settle(20_000)
    expect(mockHostRead).toHaveBeenCalledTimes(2)
  })

  it("says so when the Host does not hold the record or does not answer", async () => {
    mockHostRead.mockResolvedValueOnce({ events: [], interrupts: [] })
    const { result } = renderHook(() => useRunCollaboration("run"))
    await settle()
    expect(result.current).toEqual({ status: "absent" })
    mockHostRead.mockRejectedValueOnce(new Error("offline"))
    const other = renderHook(() => useRunCollaboration("other"))
    await settle()
    expect(other.result.current).toEqual({ status: "failed" })
  })
})

describe("useRunMaterial", () => {
  it("opens it here", async () => {
    mockLocalMaterial.mockResolvedValue({ text: "Fixed", truncated: false })
    const { result } = renderHook(() => useRunMaterial("run", "e1"))
    expect(result.current).toEqual({ status: "loading" })
    await waitFor(() =>
      expect(result.current).toEqual({ status: "ready", text: "Fixed", truncated: false })
    )
    expect(mockLocalMaterial).toHaveBeenCalledWith("run", "e1")
  })

  it("opens it from the Host, and tells a missing one from a failure", async () => {
    mockRemote = true
    mockHostRead.mockResolvedValueOnce({ events: [], interrupts: [] })
    const { result, rerender } = renderHook(({ id }) => useRunMaterial("run", id), {
      initialProps: { id: "e1" },
    })
    await waitFor(() => expect(result.current).toEqual({ status: "absent" }))
    expect(mockHostRead).toHaveBeenCalledWith({ runId: "run", materialId: "e1" })
    mockHostRead.mockRejectedValueOnce(new Error("offline"))
    rerender({ id: "e2" })
    await waitFor(() => expect(result.current).toEqual({ status: "failed" }))
  })
})
