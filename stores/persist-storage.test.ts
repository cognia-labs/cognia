// Runs in the `node` project (no jsdom docblock) on purpose: the branch that
// regressed on Node 26 is the one with NO `window`, and only the node env has
// that natively — under jsdom, `window` is non-configurable and cannot be
// removed or redefined at all.
import {
  createAccountScopedPersistLifecycle,
  keepSavedState,
  oneOf,
  persistCoalescedLocalStorage,
  persistLocalStorage,
  persistWriteFailure,
  readPersistedStorageState,
  resolvePersistStorage,
  restoreFields,
  safeLocalStorageGetItem,
  safeLocalStorageRemoveItem,
  withoutPersistWrites,
} from "./persist-storage"

type WindowHost = { window?: { localStorage?: unknown } }

/** Install a minimal browser-like `window` for the duration of `run`. */
function withWindow(localStorage: unknown, run: () => void): void {
  const host = globalThis as unknown as WindowHost
  const had = "window" in host
  const previous = host.window
  host.window = localStorage === undefined ? {} : { localStorage }
  try {
    run()
  } finally {
    if (had) host.window = previous
    else delete host.window
  }
}

describe("resolvePersistStorage", () => {
  it("returns inert storage when there is no window (SSR / CLI / sidecar / headless)", () => {
    expect(typeof window).toBe("undefined")
    const storage = resolvePersistStorage()
    expect(storage.getItem("anything")).toBeNull()
    expect(() => storage.setItem("a", "b")).not.toThrow()
    expect(() => storage.removeItem("a")).not.toThrow()
  })

  it("returns the real localStorage when the browser provides one", () => {
    const real = { getItem: jest.fn(() => null), setItem: jest.fn(), removeItem: jest.fn() }
    withWindow(real, () => {
      expect(resolvePersistStorage()).toBe(real)
    })
  })

  it("falls back to inert storage when window has no localStorage", () => {
    withWindow(undefined, () => {
      expect(resolvePersistStorage().getItem("anything")).toBeNull()
    })
  })

  it("falls back to inert storage when reading window.localStorage throws (blocked cookies)", () => {
    const host = globalThis as unknown as WindowHost
    const had = "window" in host
    const previous = host.window
    host.window = Object.defineProperty({}, "localStorage", {
      get() {
        throw new Error("SecurityError: storage is denied")
      },
    })
    try {
      expect(resolvePersistStorage().getItem("anything")).toBeNull()
    } finally {
      if (had) host.window = previous
      else delete host.window
    }
  })

  it("persistLocalStorage yields a JSON storage that round-trips through localStorage", () => {
    const backing = new Map<string, string>()
    const real = {
      getItem: (k: string) => backing.get(k) ?? null,
      setItem: (k: string, v: string) => void backing.set(k, v),
      removeItem: (k: string) => void backing.delete(k),
    }
    withWindow(real, () => {
      const storage = persistLocalStorage()
      storage?.setItem("cognia.persist-json", { state: { a: 1 }, version: 0 })
      expect(storage?.getItem("cognia.persist-json")).toEqual({ state: { a: 1 }, version: 0 })
      storage?.removeItem("cognia.persist-json")
      expect(storage?.getItem("cognia.persist-json")).toBeNull()
    })
  })

  it("persistLocalStorage is inert (never throws) with no window — the Node 26 regression", () => {
    const storage = persistLocalStorage()
    expect(() => storage?.setItem("k", { state: {}, version: 0 })).not.toThrow()
    expect(storage?.getItem("k")).toBeNull()
  })

  it("catches QuotaExceededError without throwing and supports skipShallowEqual", () => {
    const setItem = jest.fn()
    const real = {
      getItem: () => null,
      setItem,
      removeItem: jest.fn(),
    }
    withWindow(real, () => {
      const sharedTemplates = { a: 1 }
      const storage = persistLocalStorage({ skipShallowEqual: true })
      storage?.setItem("subagent", { state: { templates: sharedTemplates }, version: 0 })
      storage?.setItem("subagent", { state: { templates: sharedTemplates }, version: 0 })
      expect(setItem).toHaveBeenCalledTimes(1)

      setItem.mockImplementationOnce(() => {
        throw new Error("QuotaExceededError")
      })
      expect(() =>
        storage?.setItem("subagent", { state: { templates: { a: 2 } }, version: 0 })
      ).not.toThrow()
    })
  })

  it("remembers a refused write until storage holds the current state again", () => {
    const setItem = jest.fn()
    withWindow({ getItem: () => null, setItem, removeItem: jest.fn() }, () => {
      const storage = persistLocalStorage({ skipShallowEqual: true })
      const stored = { state: { agents: { a: 1 } }, version: 0 }
      const removed = { state: { agents: {} }, version: 0 }
      storage?.setItem("agents", stored)
      expect(persistWriteFailure("agents")).toBeNull()

      setItem.mockImplementation(() => {
        throw new Error("QuotaExceededError")
      })
      storage?.setItem("agents", removed)
      expect(persistWriteFailure("agents")).toEqual(new Error("QuotaExceededError"))
      expect(persistWriteFailure("other")).toBeNull()

      // Undone in memory: storage never held anything else.
      storage?.setItem("agents", stored)
      expect(persistWriteFailure("agents")).toBeNull()

      storage?.setItem("agents", removed)
      setItem.mockImplementation(() => undefined)
      storage?.setItem("agents", removed)
      expect(persistWriteFailure("agents")).toBeNull()
    })
  })

  it("seeds lastWritten on getItem and suppresses writes inside withoutPersistWrites", () => {
    const backing = new Map<string, string>([
      ["hydrated", JSON.stringify({ state: { count: 42 }, version: 1 })],
    ])
    const setItem = jest.fn((k: string, v: string) => void backing.set(k, v))
    const real = {
      getItem: (k: string) => backing.get(k) ?? null,
      setItem,
      removeItem: (k: string) => void backing.delete(k),
    }
    withWindow(real, () => {
      const storage = persistLocalStorage<{ count: number }>({ skipShallowEqual: true })
      expect(storage?.getItem("hydrated")).toEqual({ state: { count: 42 }, version: 1 })
      // First write matching the rehydrated value is skipped.
      storage?.setItem("hydrated", { state: { count: 42 }, version: 1 })
      expect(setItem).not.toHaveBeenCalled()

      // Suppressed writes never touch localStorage.
      withoutPersistWrites("hydrated", () => {
        storage?.setItem("hydrated", { state: { count: 99 }, version: 1 })
      })
      expect(setItem).not.toHaveBeenCalled()

      expect(safeLocalStorageGetItem("hydrated")).toBe(
        JSON.stringify({ state: { count: 42 }, version: 1 })
      )
      safeLocalStorageRemoveItem("hydrated")
      expect(safeLocalStorageGetItem("hydrated")).toBeNull()
    })
  })

  it("suppresses only the named key, so another store written meanwhile still persists", () => {
    const backing = new Map<string, string>()
    const setItem = jest.fn((k: string, v: string) => void backing.set(k, v))
    withWindow(
      { getItem: (k: string) => backing.get(k) ?? null, setItem, removeItem: jest.fn() },
      () => {
        const switching = persistLocalStorage<{ value: string }>({ skipShallowEqual: true })
        const subscriber = persistLocalStorage<{ tabs: string[] }>({ skipShallowEqual: true })
        const coalesced = persistCoalescedLocalStorage<{ tabs: string[] }>({ waitMs: 0 })
        withoutPersistWrites("switching", () => {
          switching?.setItem("switching", { state: { value: "reset" }, version: 0 })
          // A zustand subscriber reacting to the switch writes its own store.
          subscriber?.setItem("dock-tabs", { state: { tabs: ["a"] }, version: 0 })
          withoutPersistWrites("switching", () => {
            coalesced.setItem("coalesced-tabs", { state: { tabs: ["b"] }, version: 0 })
          })
          // Nested suppression of the same key unwinds without lifting it early.
          switching?.setItem("switching", { state: { value: "again" }, version: 0 })
        })
        coalesced.flush()
        expect(backing.has("switching")).toBe(false)
        expect(JSON.parse(backing.get("dock-tabs") ?? "null")).toEqual({
          state: { tabs: ["a"] },
          version: 0,
        })
        expect(JSON.parse(backing.get("coalesced-tabs") ?? "null")).toEqual({
          state: { tabs: ["b"] },
          version: 0,
        })

        // The key persists again once its scope ends.
        switching?.setItem("switching", { state: { value: "after" }, version: 0 })
        expect(JSON.parse(backing.get("switching") ?? "null")).toEqual({
          state: { value: "after" },
          version: 0,
        })
      }
    )
  })
})

describe("keepSavedState", () => {
  it("hands the saved state on, whichever version wrote it", () => {
    const saved = { width: 3 }
    expect(keepSavedState()(saved, 0)).toBe(saved)
    expect(keepSavedState()(saved, 99)).toBe(saved)
  })

  it("reads nothing from before the version a store starts over at", () => {
    const migrate = keepSavedState({ startOverBefore: 3 })
    expect(migrate({ width: 3 }, 2)).toBeUndefined()
    expect(migrate({ width: 3 }, 3)).toEqual({ width: 3 })
  })
})

describe("restoreFields", () => {
  const defaults = {
    width: 10,
    open: true,
    tags: [] as string[],
    folded: {} as Record<string, boolean>,
    nested: { mode: "a", depth: 1 },
    picked: null as string | null,
  }
  const setWidth = () => {}
  const current = { ...defaults, live: "runtime", setWidth }

  it("restores what was saved and leaves the rest of the store alone", () => {
    const saved = { width: 20, open: false, tags: ["x"], folded: { a: true }, picked: "p" }
    expect(restoreFields(defaults)(saved, current)).toEqual({ ...current, ...saved })
  })

  it("fills in what was not saved, also inside a nested value", () => {
    const merged = restoreFields(defaults)({ nested: { mode: "b" } }, current)
    expect(merged).toEqual({ ...current, nested: { mode: "b", depth: 1 } })
  })

  it("does not take a value of another type", () => {
    const saved = { width: "20", open: 1, tags: {}, folded: [], nested: { mode: 5, depth: 2 } }
    expect(restoreFields(defaults)(saved, current)).toEqual({
      ...current,
      nested: { mode: "a", depth: 2 },
    })
  })

  it("leaves out fields it does not know, so a saved one cannot replace an action", () => {
    const merged = restoreFields(defaults)({ setWidth: "x", live: "saved", gone: 1 }, current)
    expect(merged).toEqual(current)
  })

  it("runs a check after the type matched", () => {
    const merge = restoreFields(defaults, {
      width: (saved) => Math.min(saved, 50),
      picked: oneOf<string | null>(["p", "q"], null),
    })
    expect(merge({ width: 80, picked: "q" }, current)).toMatchObject({ width: 50, picked: "q" })
    expect(merge({ width: "80", picked: "z" }, current)).toMatchObject({ width: 10, picked: null })
  })

  it.each([undefined, null, [], "text", 7])("keeps the store as it is for %p", (saved) => {
    expect(restoreFields(defaults)(saved, current)).toBe(current)
  })
})

describe("persistCoalescedLocalStorage without a browser", () => {
  it("accepts the headless window storage shim without browser lifecycle methods", () => {
    jest.useFakeTimers()
    const real = { getItem: jest.fn(() => null), setItem: jest.fn(), removeItem: jest.fn() }
    try {
      withWindow(real, () => {
        const storage = persistCoalescedLocalStorage<{ a: number }>()
        expect(() => storage.setItem("headless", { state: { a: 1 }, version: 0 })).not.toThrow()
        storage.flush()
        expect(real.setItem).toHaveBeenCalledWith(
          "headless",
          JSON.stringify({ state: { a: 1 }, version: 0 })
        )
      })
    } finally {
      jest.useRealTimers()
    }
  })

  it("passes writes straight through to the inert storage and holds nothing", () => {
    jest.useFakeTimers()
    try {
      const storage = persistCoalescedLocalStorage<{ a: number }>()
      expect(() => storage.setItem("k", { state: { a: 1 }, version: 0 })).not.toThrow()
      // No pending entry means no timer left running in a CLI/sidecar process.
      expect(storage.hasPending()).toBe(false)
      expect(jest.getTimerCount()).toBe(0)
      expect(storage.getItem("k")).toBeNull()
    } finally {
      jest.useRealTimers()
    }
  })
})

describe("createAccountScopedPersistLifecycle & readPersistedStorageState", () => {
  it("parses valid envelopes, checks expectedVersion, and rejects malformed JSON", () => {
    const map = new Map<string, string>([
      ["k-ok", JSON.stringify({ state: { tab: "a" }, version: 3 })],
      ["k-old", JSON.stringify({ state: { tab: "old" }, version: 2 })],
      ["k-bad", "{not-json"],
      ["k-null", "null"],
    ])
    const fake = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => map.set(k, v),
      removeItem: (k: string) => map.delete(k),
    }
    withWindow(fake, () => {
      expect(readPersistedStorageState("k-ok", 3)).toEqual({ tab: "a" })
      expect(readPersistedStorageState("k-old", 3)).toBeUndefined()
      expect(readPersistedStorageState("k-bad")).toBeUndefined()
      expect(readPersistedStorageState("k-null")).toBeUndefined()
      expect(readPersistedStorageState("k-missing")).toBeUndefined()
    })
  })

  it("flushes outgoing key, cancels incoming key, suppresses write-back on activate/clear, and purges cleanly", () => {
    const map = new Map<string, string>([
      ["base", JSON.stringify({ state: { value: "guest" } })],
      ["base:acct-a", JSON.stringify({ state: { value: "a" } })],
      ["base:acct-b", JSON.stringify({ state: { value: "b" } })],
    ])
    const fake = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: jest.fn((k: string, v: string) => map.set(k, v)),
      removeItem: jest.fn((k: string) => map.delete(k)),
    }
    withWindow(fake, () => {
      let currentName = "base"
      let currentState = { value: "guest" }
      const storage = { flush: jest.fn(), cancel: jest.fn() }
      const onPurge = jest.fn()
      const persist = persistLocalStorage<{ value: string }>({ skipShallowEqual: true })
      const lifecycle = createAccountScopedPersistLifecycle<{ value: string }>({
        baseKey: "base",
        keyForAccount: (id) => `base:${id}`,
        storage,
        store: {
          setState: (partial) => {
            currentState = { ...currentState, ...partial }
            persist!.setItem(currentName, { state: currentState, version: 0 })
          },
          persist: {
            getOptions: () => ({ name: currentName }),
            setOptions: ({ name }) => {
              currentName = name
            },
          },
        },
        readState: (key) => readPersistedStorageState<{ value: string }>(key) ?? { value: "empty" },
        resetState: () => ({ value: "reset" }),
        onPurge,
      })

      lifecycle.activate("acct-a")
      expect(storage.flush).toHaveBeenCalledWith("base")
      expect(storage.cancel).toHaveBeenCalledWith("base:acct-a")
      expect(currentName).toBe("base:acct-a")
      expect(currentState).toEqual({ value: "a" })
      expect(fake.setItem).not.toHaveBeenCalled()

      // Re-activating the same account flushes any pending coalesced write for
      // it before reading back, rather than cancelling its own pending write.
      storage.flush.mockClear()
      storage.cancel.mockClear()
      lifecycle.activate("acct-a")
      expect(storage.flush).toHaveBeenCalledWith("base:acct-a")
      expect(storage.cancel).not.toHaveBeenCalled()

      lifecycle.clear()
      expect(storage.flush).toHaveBeenCalledWith("base:acct-a")
      expect(storage.cancel).toHaveBeenCalledWith("base")
      expect(currentName).toBe("base")
      expect(currentState).toEqual({ value: "reset" })
      expect(fake.setItem).not.toHaveBeenCalled()
      expect(map.get("base")).toContain("guest")

      lifecycle.purge("acct-b")
      expect(storage.cancel).toHaveBeenCalledWith("base:acct-b")
      expect(fake.removeItem).toHaveBeenCalledWith("base:acct-b")
      expect(onPurge).toHaveBeenCalledWith("acct-b")
    })
  })

  it("keeps a pending signed-out write when clear() runs on the signed-out key", () => {
    const map = new Map<string, string>([["base", JSON.stringify({ state: { value: "old" } })]])
    const fake = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: jest.fn((k: string, v: string) => void map.set(k, v)),
      removeItem: jest.fn((k: string) => void map.delete(k)),
    }
    // A browser-like window: coalesced writes wait on a timer until flushed.
    const host = globalThis as unknown as WindowHost & { addEventListener?: unknown }
    withWindow(fake, () => {
      ;(host.window as Record<string, unknown>).addEventListener = () => undefined
      let currentName = "base"
      let currentState = { value: "old" }
      const storage = persistCoalescedLocalStorage<{ value: string }>({ waitMs: 60_000 })
      const write = () => storage.setItem(currentName, { state: currentState, version: 0 })
      const lifecycle = createAccountScopedPersistLifecycle<{ value: string }>({
        baseKey: "base",
        keyForAccount: (id) => `base:${id}`,
        storage,
        store: {
          setState: (partial) => {
            currentState = { ...currentState, ...partial }
            write()
          },
          persist: {
            getOptions: () => ({ name: currentName }),
            setOptions: ({ name }) => {
              currentName = name
            },
          },
        },
        readState: (key) => readPersistedStorageState<{ value: string }>(key) ?? { value: "empty" },
        resetState: () => ({ value: "reset" }),
      })

      // A signed-out edit is still inside the coalescing window…
      currentState = { value: "edited" }
      write()
      expect(storage.hasPending("base")).toBe(true)
      // …when a lock/sign-out lifecycle clears the already signed-out store.
      lifecycle.clear()

      expect(readPersistedStorageState("base")).toEqual({ value: "edited" })
      expect(storage.hasPending("base")).toBe(false)
      // Memory still fails closed to the reset state, and that reset is not written.
      expect(currentState).toEqual({ value: "reset" })
      expect(readPersistedStorageState("base")).toEqual({ value: "edited" })
    })
  })
})
