/**
 * @jest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react"

import type { SyncableTable } from "@/lib/sync/types"

const listeners = new Set<() => void>()
let behind: readonly SyncableTable[] = []
let states: Record<string, { lastSyncAt: number | null; lastError: string | null }> = {}
const runSyncDown = jest.fn<Promise<unknown>, [unknown]>()
jest.mock("@/lib/sync/companion-sync", () => ({
  runSyncDown: (opts: unknown) => runSyncDown(opts),
  subscribeSyncStates: (listener: () => void) => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  },
  syncTablesBehind: () => behind,
  snapshotSyncStates: () => states,
}))
jest.mock("next-intl", () => ({
  useTranslations: (namespace: string) => (key: string) => `${namespace.split(".").pop()}:${key}`,
}))

import { useMirrorCatchUp } from "./use-mirror-catch-up"

function setBehind(tables: SyncableTable[]) {
  act(() => {
    behind = tables
    for (const listener of [...listeners]) listener()
  })
}

beforeEach(() => {
  behind = []
  states = {}
  listeners.clear()
  runSyncDown.mockReset().mockResolvedValue([])
})

it("follows the tables that fall behind and catch up", () => {
  const { result, unmount } = renderHook(() => useMirrorCatchUp())
  expect(result.current.behind).toEqual([])
  setBehind(["sessions", "messages"])
  expect(result.current.behind).toEqual(["sessions", "messages"])
  expect(result.current.behindNames).toBe("tableLabels:sessions · tableLabels:messages")
  setBehind([])
  expect(result.current.behind).toEqual([])
  unmount()
  expect(listeners.size).toBe(0)
})

it("asks only for the tables that are behind, and says when it is done", async () => {
  setBehind(["issues"])
  let settle!: () => void
  runSyncDown.mockReturnValue(new Promise((resolve) => (settle = () => resolve([]))))
  const { result } = renderHook(() => useMirrorCatchUp())
  act(() => result.current.retry())
  expect(runSyncDown).toHaveBeenCalledWith({ only: ["issues"] })
  expect(result.current.retrying).toBe(true)
  await act(async () => settle())
  expect(result.current.retrying).toBe(false)
})

it("stays usable after a retry that throws, and asks nothing when nothing is behind", async () => {
  const { result } = renderHook(() => useMirrorCatchUp())
  act(() => result.current.retry())
  expect(runSyncDown).not.toHaveBeenCalled()
  setBehind(["issues"])
  runSyncDown.mockRejectedValue(new Error("link went away"))
  await act(async () => result.current.retry())
  expect(result.current.retrying).toBe(false)
  expect(result.current.behind).toEqual(["issues"])
})

it("tells a first fill still under way from one that has settled, failures included", () => {
  states = {
    sessions: { lastSyncAt: 1, lastError: null },
    messages: { lastSyncAt: null, lastError: null },
  }
  const { result } = renderHook(() => useMirrorCatchUp())
  expect(result.current.filling).toBe(true)
  states = { ...states, messages: { lastSyncAt: null, lastError: "timed out" } }
  setBehind(["messages"])
  expect(result.current.filling).toBe(false)
})
