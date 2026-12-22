import { invokeCancellable } from "./cancellable-invoke"

type Args = Record<string, unknown> & { execution?: { id: string; cancel?: boolean } }

describe("invokeCancellable", () => {
  it("adds nothing to a call without a signal", async () => {
    const send = jest.fn(async () => 1)
    await expect(invokeCancellable(send, { a: 1 })).resolves.toBe(1)
    expect(send).toHaveBeenCalledWith({ a: 1 })
  })

  it("names each call and cancels only that one", async () => {
    const calls: Args[] = []
    const send = (args: Args) => {
      calls.push(args)
      if (args.execution?.cancel) return Promise.resolve(null)
      return args.tool === "quick" ? Promise.resolve("done") : new Promise(() => {})
    }
    const controller = new AbortController()
    const slow = invokeCancellable(send, { tool: "slow" }, controller.signal)
    const quick = invokeCancellable(send, { tool: "quick" }, new AbortController().signal)

    // The native call never answers; the caller settles anyway.
    controller.abort(new Error("stopped by the user"))
    await expect(slow).rejects.toThrow("stopped by the user")
    await expect(quick).resolves.toBe("done")
    expect(calls).toHaveLength(3)
    expect(calls[2]).toEqual({
      tool: "slow",
      execution: { id: calls[0].execution?.id, cancel: true },
    })
    expect(calls[1].execution?.id).not.toBe(calls[0].execution?.id)
  })

  it("sends nothing when already aborted and no cancel after the call ended", async () => {
    const send = jest.fn(async () => "done")
    const done = new AbortController()
    await invokeCancellable(send, {}, done.signal)
    done.abort()
    expect(send).toHaveBeenCalledTimes(1)
    await expect(invokeCancellable(send, {}, done.signal)).rejects.toThrow()
    expect(send).toHaveBeenCalledTimes(1)
  })

  it("keeps the abort when delivering the cancel fails", async () => {
    const send = (args: Args) =>
      args.execution?.cancel
        ? Promise.reject(new Error("transport down"))
        : new Promise<never>(() => {})
    const controller = new AbortController()
    const call = invokeCancellable(send, {}, controller.signal)
    controller.abort(new Error("stopped"))
    await expect(call).rejects.toThrow("stopped")
  })
})
