import {
  ACCOUNT_WRITE_FLUSH_TIMEOUT_MS,
  flushPendingAccountWrites,
  holdAccountSwitchUntil,
  registerPendingAccountWriteFlusher,
  settlePendingAccountWrites,
} from "./pending-write-flush"

describe("pending account writes", () => {
  const unregister: Array<() => void> = []

  beforeEach(() => jest.useFakeTimers())
  afterEach(() => {
    unregister.splice(0).forEach((dispose) => dispose())
    jest.useRealTimers()
  })

  it("unregisters owners and leaves revocation synchronous when none remain", () => {
    const flush = jest.fn(async () => {})
    const dispose = registerPendingAccountWriteFlusher(flush)
    dispose()
    expect(flushPendingAccountWrites()).toBeUndefined()
    expect(flush).not.toHaveBeenCalled()
  })

  it("awaits every writer, including a slow writer after another throws", async () => {
    const error = new Error("disk full")
    let release!: () => void
    unregister.push(
      registerPendingAccountWriteFlusher(() => {
        throw error
      })
    )
    unregister.push(
      registerPendingAccountWriteFlusher(
        () =>
          new Promise<void>((resolve) => {
            release = resolve
          })
      )
    )
    const result = flushPendingAccountWrites()!
    const failed = expect(result).rejects.toBe(error)
    let settled = false
    void result.then(
      () => {
        settled = true
      },
      () => {
        settled = true
      }
    )
    await Promise.resolve()
    expect(settled).toBe(false)
    release()
    await failed
    expect(jest.getTimerCount()).toBe(0)
  })

  it("bounds all writers together and signals retention on timeout", async () => {
    const aborts: string[] = []
    for (const id of ["artifacts", "other"]) {
      unregister.push(
        registerPendingAccountWriteFlusher((signal) => {
          signal.addEventListener("abort", () => aborts.push(id))
          return new Promise<void>(() => {})
        })
      )
    }
    const failed = expect(flushPendingAccountWrites()).rejects.toThrow("timed out")
    await jest.advanceTimersByTimeAsync(ACCOUNT_WRITE_FLUSH_TIMEOUT_MS)
    await failed
    expect(aborts).toEqual(["artifacts", "other"])
    expect(jest.getTimerCount()).toBe(0)
  })

  it("reports all failed writers", async () => {
    const errors = [new Error("first"), new Error("second")]
    for (const error of errors) {
      unregister.push(
        registerPendingAccountWriteFlusher(async () => {
          throw error
        })
      )
    }
    await expect(flushPendingAccountWrites()).rejects.toMatchObject({ errors })
  })

  it("holds a switch until one write has settled, and leaves its failure to its caller", async () => {
    let fail!: (error: Error) => void
    const write = holdAccountSwitchUntil(
      new Promise<void>((_resolve, reject) => {
        fail = reject
      })
    )
    let switched = false
    const settling = flushPendingAccountWrites()!.then(() => {
      switched = true
    })
    await jest.advanceTimersByTimeAsync(ACCOUNT_WRITE_FLUSH_TIMEOUT_MS - 1)
    expect(switched).toBe(false)

    fail(new Error("keychain locked"))
    await expect(write).rejects.toThrow("keychain locked")
    await settling
    expect(flushPendingAccountWrites()).toBeUndefined()
  })

  it("drains writes added while another writer is settling without restarting the budget", async () => {
    const first = Promise.withResolvers<void>()
    const late = Promise.withResolvers<void>()
    const last = Promise.withResolvers<void>()
    unregister.push(registerPendingAccountWriteFlusher(() => first.promise))
    let finished = false
    const flushing = flushPendingAccountWrites()!.finally(() => {
      finished = true
    })
    try {
      await jest.advanceTimersByTimeAsync(ACCOUNT_WRITE_FLUSH_TIMEOUT_MS - 10)
      holdAccountSwitchUntil(late.promise)
      first.resolve()
      await jest.advanceTimersByTimeAsync(1)
      expect(finished).toBe(false)
      holdAccountSwitchUntil(last.promise)
      late.resolve()
      await jest.advanceTimersByTimeAsync(8)
      expect(finished).toBe(false)
      const failed = expect(flushing).rejects.toThrow("timed out")
      await jest.advanceTimersByTimeAsync(1)
      await failed
      expect(jest.getTimerCount()).toBe(0)
    } finally {
      first.resolve()
      late.resolve()
      last.resolve()
      await flushing.catch(() => undefined)
    }
  })

  it("settles a failed flush for switch paths without throwing", async () => {
    unregister.push(
      registerPendingAccountWriteFlusher(async () => {
        throw new Error("disk full")
      })
    )
    await expect(settlePendingAccountWrites()).resolves.toBeUndefined()
  })

  it("settles immediately when nothing is pending", async () => {
    await expect(settlePendingAccountWrites()).resolves.toBeUndefined()
  })
})
