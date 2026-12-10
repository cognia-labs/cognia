/**
 * @jest-environment jsdom
 */
import "fake-indexeddb/auto"
import { act, renderHook } from "@testing-library/react"
import {
  __resetDbForTesting,
  activateAccountDatabase,
  clearAccountDatabaseSelection,
  getDb,
} from "@/lib/db/schema"
import { useActiveDatabaseEpoch } from "./use-active-database-epoch"

afterEach(async () => {
  clearAccountDatabaseSelection()
  await getDb()
    .delete()
    .catch(() => undefined)
  __resetDbForTesting()
})

describe("useActiveDatabaseEpoch (F28)", () => {
  it("increments reactively whenever activateAccountDatabase switches partitions", () => {
    const { result } = renderHook(() => useActiveDatabaseEpoch())
    const initial = result.current

    act(() => {
      activateAccountDatabase("epoch-acct-a")
    })
    const afterA = result.current
    expect(afterA).toBeGreaterThan(initial)

    act(() => {
      activateAccountDatabase("epoch-acct-b")
    })
    expect(result.current).toBeGreaterThan(afterA)
  })
})
