/**
 * @jest-environment jsdom
 */

import { renderHook } from "@testing-library/react"
import { activeDatabaseEpoch } from "@/lib/db/schema"

const mockUseLiveQuery = jest.fn()
jest.mock("dexie-react-hooks", () => ({
  useLiveQuery: (...args: unknown[]) => mockUseLiveQuery(...args),
}))

jest.mock("@/lib/db/connector-drafts", () => ({
  listAllPendingDrafts: jest.fn(),
}))

import {
  usePendingDrafts,
  usePendingDraftCounts,
  usePendingDraftsQuery,
} from "./use-pending-drafts"

const DRAFTS = [
  { id: "d1", conversationKey: "slack:a1:C1", status: "pending", createdAt: 3, segments: [] },
  { id: "d2", conversationKey: "slack:a1:C1", status: "pending", createdAt: 2, segments: [] },
  { id: "d3", conversationKey: "lark:a2:U9", status: "pending", createdAt: 1, segments: [] },
]

const tagged = <T>(rows: T, epoch = activeDatabaseEpoch()) => ({ epoch, rows })

describe("usePendingDrafts", () => {
  it("returns the live-queried rows", () => {
    mockUseLiveQuery.mockReturnValue(tagged(DRAFTS))
    const { result } = renderHook(() => usePendingDrafts())
    expect(result.current).toHaveLength(3)
  })

  it("falls back to an empty array before the query resolves", () => {
    mockUseLiveQuery.mockReturnValue(undefined)
    const { result } = renderHook(() => usePendingDrafts())
    expect(result.current).toEqual([])
  })
})

describe("usePendingDraftsQuery", () => {
  it("keeps the loading state as undefined so callers can show a skeleton", () => {
    mockUseLiveQuery.mockReturnValue(undefined)
    const { result } = renderHook(() => usePendingDraftsQuery())
    expect(result.current).toBeUndefined()
  })

  it("returns an empty queue as [] once resolved", () => {
    mockUseLiveQuery.mockReturnValue(tagged([]))
    const { result } = renderHook(() => usePendingDraftsQuery())
    expect(result.current).toEqual([])
  })
})

describe("usePendingDraftCounts", () => {
  it("groups pending drafts by conversationKey", () => {
    mockUseLiveQuery.mockReturnValue(tagged(DRAFTS))
    const { result } = renderHook(() => usePendingDraftCounts())
    expect(result.current.get("slack:a1:C1")).toBe(2)
    expect(result.current.get("lark:a2:U9")).toBe(1)
    expect(result.current.get("missing")).toBeUndefined()
  })

  it("returns an empty map when there are no drafts", () => {
    mockUseLiveQuery.mockReturnValue(tagged([]))
    const { result } = renderHook(() => usePendingDraftCounts())
    expect(result.current.size).toBe(0)
  })
})

describe("usePendingDraftsQuery account-switch reactivity (F28, B4)", () => {
  it("passes the active database epoch into useLiveQuery deps", () => {
    mockUseLiveQuery.mockClear()
    mockUseLiveQuery.mockReturnValue(tagged([]))
    renderHook(() => usePendingDraftsQuery())
    const deps = mockUseLiveQuery.mock.calls[0]?.[1] as unknown[]
    expect(Array.isArray(deps)).toBe(true)
    expect(deps).toHaveLength(1)
    expect(typeof deps[0]).toBe("number")
  })

  it("treats stale-epoch liveQuery results as loading (undefined) on the first render tick after account switch", () => {
    mockUseLiveQuery.mockReturnValue(tagged(DRAFTS, activeDatabaseEpoch() - 1))
    const { result: queryResult } = renderHook(() => usePendingDraftsQuery())
    expect(queryResult.current).toBeUndefined()

    const { result: draftsResult } = renderHook(() => usePendingDrafts())
    expect(draftsResult.current).toEqual([])
  })
})
