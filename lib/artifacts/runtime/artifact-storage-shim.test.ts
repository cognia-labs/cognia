import {
  installArtifactStorage,
  readStorageInitEntries,
  type ArtifactStorageApi,
  type ArtifactStorageScope,
} from "./artifact-storage-shim"
import {
  attachArtifactStorage,
  createMemoryArtifactStorage,
  type ArtifactStorageBackend,
} from "./storage-host"
import { STORAGE_LIMITS, type StorageEntry } from "./storage-protocol"

/** The host's per-request deadline in these tests, so a hung backend is quick. */
const HOST_TIMEOUT_MS = 15
const pastHostDeadline = () => new Promise((resolve) => setTimeout(resolve, HOST_TIMEOUT_MS * 3))

/** Lets the port deliver: messages hop through the event loop, not microtasks. */
const flush = async (rounds = 4) => {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

interface Harness {
  scope: ArtifactStorageScope & {
    localStorage: Storage
    sessionStorage: Storage
    cognia: { storage: ArtifactStorageApi }
  }
  /** Fire every pending shim timer (request timeouts). */
  fireTimers(): void
  errors: unknown[][]
  dispose(): void
}

/**
 * Wire the shim to a real host over a real MessageChannel, exactly as the
 * shell and the preview do, with the shim's timers under the test's control.
 */
function harness(entries: StorageEntry[], backend: ArtifactStorageBackend): Harness {
  let port: MessagePort | null = null
  const attached = attachArtifactStorage(
    {
      postMessage: (_message: unknown, _origin: string, transfer: Transferable[] = []) => {
        port = transfer[0] as MessagePort
      },
    },
    entries,
    backend,
    { timeoutMs: HOST_TIMEOUT_MS }
  )
  const timers = new Map<number, () => void>()
  let nextTimer = 1
  const errors: unknown[][] = []
  const scope = {
    console: { error: (...args: unknown[]) => void errors.push(args) },
    DOMException,
    setTimeout: ((fn: () => void) => {
      const id = nextTimer++
      timers.set(id, fn)
      return id
    }) as unknown as typeof setTimeout,
    clearTimeout: ((id: number) => void timers.delete(id)) as unknown as typeof clearTimeout,
  } as Harness["scope"]
  const teardown = installArtifactStorage(scope, port!, entries)
  return {
    scope,
    errors,
    fireTimers() {
      const pending = [...timers.values()]
      timers.clear()
      for (const fn of pending) fn()
    },
    dispose() {
      teardown()
      attached.dispose()
    },
  }
}

describe("readStorageInitEntries", () => {
  it("keeps only well-formed, first-seen pairs", () => {
    expect(
      readStorageInitEntries([
        ["a", 1],
        ["a", 2],
        ["", 3],
        ["b", undefined],
        ["c"],
        "d",
        ["e", { ok: true }],
      ])
    ).toEqual([
      ["a", 1],
      ["e", { ok: true }],
    ])
    expect(readStorageInitEntries({})).toEqual([])
  })
})

describe("installArtifactStorage", () => {
  it("serves the preloaded data synchronously through localStorage", () => {
    const h = harness(
      [
        ["theme", "dark"],
        ["todos", [{ text: "a", done: false }]],
      ],
      createMemoryArtifactStorage()
    )
    const { localStorage } = h.scope
    expect(localStorage.getItem("theme")).toBe("dark")
    expect(localStorage.getItem("todos")).toBe('[{"text":"a","done":false}]')
    expect(localStorage.getItem("missing")).toBeNull()
    expect(localStorage.length).toBe(2)
    expect(localStorage.key(1)).toBe("todos")
    expect(localStorage.key(9)).toBeNull()
    expect((localStorage as unknown as Record<string, string>).theme).toBe("dark")
    expect(Object.keys(localStorage)).toEqual(["theme", "todos"])
    h.dispose()
  })

  it("writes through to the host and reads its own writes at once", async () => {
    const store = createMemoryArtifactStorage()
    const h = harness([], store)
    h.scope.localStorage.setItem("todos", "[1,2]")
    ;(h.scope.localStorage as unknown as Record<string, string>).count = "3"
    expect(h.scope.localStorage.getItem("todos")).toBe("[1,2]")
    await flush()
    expect(store.snapshot()).toEqual([
      ["todos", "[1,2]"],
      ["count", "3"],
    ])
    h.scope.localStorage.removeItem("todos")
    delete (h.scope.localStorage as unknown as Record<string, string>).count
    await flush()
    expect(store.snapshot()).toEqual([])
    h.dispose()
  })

  it("throws QuotaExceededError synchronously and keeps the old value", () => {
    const h = harness([["k", "old"]], createMemoryArtifactStorage([["k", "old"]]))
    expect(() => h.scope.localStorage.setItem("k", "x".repeat(STORAGE_LIMITS.valueBytes))).toThrow(
      expect.objectContaining({ name: "QuotaExceededError" })
    )
    expect(h.scope.localStorage.getItem("k")).toBe("old")
    expect(() => h.scope.localStorage.setItem("", "v")).toThrow(TypeError)
    h.dispose()
  })

  it("resolves cognia.storage.set once the host has committed it", async () => {
    const store = createMemoryArtifactStorage()
    const h = harness([], store)
    const done = h.scope.cognia.storage.set("todos", { items: ["a"] })
    await expect(h.scope.cognia.storage.get("todos")).resolves.toEqual({ items: ["a"] })
    await flush()
    await expect(done).resolves.toBeUndefined()
    expect(store.snapshot()).toEqual([["todos", { items: ["a"] }]])
    await expect(h.scope.cognia.storage.keys()).resolves.toEqual(["todos"])
    await h.scope.cognia.storage.delete("todos")
    await expect(h.scope.cognia.storage.get("todos")).resolves.toBeNull()
    await expect(h.scope.cognia.storage.set("k", Number.NaN)).rejects.toBeInstanceOf(TypeError)
    h.dispose()
  })

  it("rolls a refused write back and reports it", async () => {
    const store = createMemoryArtifactStorage([["k", "old"]])
    const h = harness([["k", "old"]], {
      handle: async (request) =>
        request.method === "storage.set"
          ? { requestId: request.requestId, ok: false, error: { code: "quota_exceeded" } }
          : store.handle(request),
    })
    const done = h.scope.cognia.storage.set("k", "new")
    expect(h.scope.localStorage.getItem("k")).toBe("new")
    await flush()
    await expect(done).rejects.toMatchObject({ name: "QuotaExceededError" })
    expect(h.scope.localStorage.getItem("k")).toBe("old")

    h.scope.localStorage.setItem("k", "again")
    await flush()
    expect(h.scope.localStorage.getItem("k")).toBe("old")
    expect(h.errors).toHaveLength(1)
    h.dispose()
  })

  it("reads the key back when a write's outcome is unknown", async () => {
    // The host commits the write but its answer never arrives.
    const store = createMemoryArtifactStorage()
    const h = harness([], {
      handle: async (request) => {
        if (request.method === "storage.set") {
          await store.handle(request)
          return new Promise(() => undefined)
        }
        return store.handle(request)
      },
    })
    const done = h.scope.cognia.storage.set("k", "v")
    await pastHostDeadline()
    await flush()
    await expect(done).resolves.toBeUndefined()
    expect(h.scope.localStorage.getItem("k")).toBe("v")
    h.dispose()
  })

  it("adopts the host's value after an unknown outcome the host did not commit", async () => {
    const store = createMemoryArtifactStorage([["k", "host"]])
    const h = harness([["k", "host"]], {
      handle: (request) =>
        request.method === "storage.set" ? new Promise(() => undefined) : store.handle(request),
    })
    void h.scope.cognia.storage.set("k", "local")
    await pastHostDeadline()
    await flush()
    expect(h.scope.localStorage.getItem("k")).toBe("host")
    h.dispose()
  })

  it("stops writing once the host revokes the scope", async () => {
    const h = harness([], {
      handle: async (request) => ({
        requestId: request.requestId,
        ok: false,
        error: { code: "scope_revoked" },
      }),
    })
    await expect(h.scope.cognia.storage.set("k", 1)).rejects.toMatchObject({
      name: "ScopeRevokedError",
    })
    expect(() => h.scope.localStorage.setItem("k", "1")).toThrow(
      expect.objectContaining({ name: "ScopeRevokedError" })
    )
    await expect(h.scope.cognia.storage.get("k")).rejects.toMatchObject({
      name: "ScopeRevokedError",
    })
    h.dispose()
  })

  it("keeps sessionStorage in memory, apart from the app's data", async () => {
    const store = createMemoryArtifactStorage()
    const h = harness([], store)
    h.scope.sessionStorage.setItem("tab", "2")
    expect(h.scope.sessionStorage.getItem("tab")).toBe("2")
    expect(h.scope.localStorage.getItem("tab")).toBeNull()
    await flush()
    expect(store.snapshot()).toEqual([])
    h.scope.sessionStorage.clear()
    expect(h.scope.sessionStorage.length).toBe(0)
    h.dispose()
  })

  it("settles a write on its own deadline when nothing answers", async () => {
    // A bare channel with nobody on the far end: only the shim's timer can end it.
    const channel = new MessageChannel()
    const timers: Array<() => void> = []
    const scope = {
      console: { error: () => undefined },
      DOMException,
      setTimeout: ((fn: () => void) => timers.push(fn)) as unknown as typeof setTimeout,
      clearTimeout: (() => undefined) as unknown as typeof clearTimeout,
    } as unknown as Harness["scope"]
    const teardown = installArtifactStorage(scope, channel.port2, [])
    const done = scope.cognia.storage.set("k", "v")
    // The write times out, the read-back it triggers times out too; the
    // outcome stays unknown, so the local value stands.
    timers.shift()?.()
    await flush()
    timers.shift()?.()
    await expect(done).resolves.toBeUndefined()
    expect(scope.localStorage.getItem("k")).toBe("v")
    teardown()
    channel.port1.close()
  })

  it("rejects pending writes on teardown", async () => {
    const h = harness([], { handle: () => new Promise(() => undefined) })
    const done = h.scope.cognia.storage.set("k", 1)
    h.dispose()
    await expect(done).rejects.toMatchObject({ name: "ScopeRevokedError" })
  })
})
