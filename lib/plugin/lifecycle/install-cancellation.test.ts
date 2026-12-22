import {
  installCancellation,
  PluginInstallCancelledError,
  throwIfInstallCancelled,
} from "./install-cancellation"

describe("install cancellation", () => {
  it("asks for nothing without a signal, or before it aborts", () => {
    expect(installCancellation(undefined)).toBeNull()
    expect(installCancellation(new AbortController().signal)).toBeNull()
    expect(() => throwIfInstallCancelled(new AbortController().signal)).not.toThrow()
  })

  it("says why the caller cancelled when the caller said so", () => {
    const controller = new AbortController()
    controller.abort(new Error("closed the dialog"))
    const cancelled = installCancellation(controller.signal)
    expect(cancelled).toBeInstanceOf(PluginInstallCancelledError)
    expect(cancelled?.message).toBe("closed the dialog")
    expect(cancelled?.cause).toBe(controller.signal.reason)
  })

  it("has a message of its own for a reason that is no error", () => {
    const controller = new AbortController()
    controller.abort("user")
    expect(() => throwIfInstallCancelled(controller.signal)).toThrow("The install was cancelled")
  })
})
