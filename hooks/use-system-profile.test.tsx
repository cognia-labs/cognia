/**
 * @jest-environment jsdom
 */

import { renderHook, waitFor, act } from "@testing-library/react"
import { useSystemProfile } from "./use-system-profile"

describe("useSystemProfile", () => {
  it("loads profile and refreshes on demand", async () => {
    let calls = 0
    const deps = {
      dataDirLoader: async () => {
        calls += 1
        return `/tmp/data-${calls}`
      },
    }
    const { result } = renderHook(() => useSystemProfile(deps))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.profile?.runtime.dataDir).toBe("/tmp/data-1")

    await act(async () => {
      await result.current.refresh()
    })
    expect(result.current.profile?.runtime.dataDir).toBe("/tmp/data-2")
  })
})
