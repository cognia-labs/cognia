/** @jest-environment jsdom */

import { act, renderHook, waitFor } from "@testing-library/react"

import { notifyCollabScopeChanged } from "@/lib/collab/scope-events"

import { useCurrentCollabOrgId } from "./use-current-collab-org"

describe("useCurrentCollabOrgId (F25)", () => {
  it("is undefined until read, then names the bound org", async () => {
    const read = jest.fn(async () => "org_a")
    const { result } = renderHook(() => useCurrentCollabOrgId({ read }))
    expect(result.current).toBeUndefined()
    await waitFor(() => expect(result.current).toBe("org_a"))
  })

  it("is null when there is no collaboration org, or the read fails", async () => {
    const none = renderHook(() => useCurrentCollabOrgId({ read: async () => null }))
    await waitFor(() => expect(none.result.current).toBeNull())
    const failing = renderHook(() =>
      useCurrentCollabOrgId({
        read: async () => {
          throw new Error("registry unavailable")
        },
      })
    )
    await waitFor(() => expect(failing.result.current).toBeNull())
  })

  it("re-reads after an org switch, hiding the old org meanwhile", async () => {
    let org = "org_a"
    let release: () => void = () => {}
    const read = jest.fn(
      () =>
        new Promise<string>((resolve) => {
          if (org === "org_a") resolve(org)
          else release = () => resolve(org)
        })
    )
    const { result } = renderHook(() => useCurrentCollabOrgId({ read }))
    await waitFor(() => expect(result.current).toBe("org_a"))

    org = "org_b"
    act(() => notifyCollabScopeChanged())
    expect(result.current).toBeUndefined()
    await act(async () => release())
    await waitFor(() => expect(result.current).toBe("org_b"))
  })
})
