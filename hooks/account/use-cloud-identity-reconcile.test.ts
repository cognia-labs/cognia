/** @jest-environment jsdom */
import { renderHook } from "@testing-library/react"

import { useCloudIdentityReconcile } from "./use-cloud-identity-reconcile"

function setVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state })
}

afterEach(() => setVisibility("visible"))

describe("useCloudIdentityReconcile", () => {
  it("reconciles the open profile once on mount", () => {
    const reconcile = jest.fn(async () => "nothing-to-do" as const)
    renderHook(() => useCloudIdentityReconcile("acct_a", true, { reconcile }))
    expect(reconcile).toHaveBeenCalledTimes(1)
    expect(reconcile).toHaveBeenCalledWith("acct_a")
  })

  it("does nothing while disabled or without a profile", () => {
    const reconcile = jest.fn(async () => "nothing-to-do" as const)
    renderHook(() => useCloudIdentityReconcile("acct_a", false, { reconcile }))
    renderHook(() => useCloudIdentityReconcile(null, true, { reconcile }))
    expect(reconcile).not.toHaveBeenCalled()
  })

  it("runs again on returning to the foreground and on reconnecting, not while hidden", () => {
    const reconcile = jest.fn(async () => "nothing-to-do" as const)
    renderHook(() => useCloudIdentityReconcile("acct_a", true, { reconcile }))
    setVisibility("hidden")
    document.dispatchEvent(new Event("visibilitychange"))
    expect(reconcile).toHaveBeenCalledTimes(1)
    setVisibility("visible")
    document.dispatchEvent(new Event("visibilitychange"))
    window.dispatchEvent(new Event("online"))
    expect(reconcile).toHaveBeenCalledTimes(3)
  })

  it("stops listening when unmounted or when the profile changes", () => {
    const reconcile = jest.fn(async (_id: string) => "nothing-to-do" as const)
    const { rerender, unmount } = renderHook(
      ({ id }) => useCloudIdentityReconcile(id, true, { reconcile }),
      { initialProps: { id: "acct_a" } }
    )
    rerender({ id: "acct_b" })
    expect(reconcile.mock.calls.map(([id]) => id)).toEqual(["acct_a", "acct_b"])
    unmount()
    window.dispatchEvent(new Event("online"))
    expect(reconcile).toHaveBeenCalledTimes(2)
  })

  it("keeps a failed reconcile from becoming an unhandled rejection", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
    const reconcile = jest.fn(async () => {
      throw new Error("boom")
    })
    renderHook(() => useCloudIdentityReconcile("acct_a", true, { reconcile }))
    await Promise.resolve()
    await Promise.resolve()
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })
})
