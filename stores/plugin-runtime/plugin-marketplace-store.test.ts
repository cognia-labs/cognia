/**
 * @jest-environment jsdom
 *
 * Coverage for `plugin-marketplace-store.ts`. The person's marks are persisted
 * to localStorage per account; jsdom supplies the backing store.
 */

import {
  __resetAccountStorageRegistryForTesting,
  activateAccountStorageLifecycles,
  clearAccountStorageLifecycles,
  purgeAccountStorageLifecycles,
} from "@/lib/accounts/account-storage-registry"
import { flushPendingPersistWrites } from "@/stores/persist-storage"
import type { PluginMarketplaceEntry } from "@/hooks/plugins/use-plugin-marketplace"
import { usePluginMarketplaceStore } from "./plugin-marketplace-store"

const getStore = () => usePluginMarketplaceStore.getState()

const entry = (id: string, over: Partial<PluginMarketplaceEntry> = {}): PluginMarketplaceEntry => ({
  id,
  name: `Plugin ${id}`,
  version: "1.0.0",
  type: "plugin",
  ...over,
})
const favoriteKeys = () => Object.keys(getStore().favorites)
const stored = (key: string) => JSON.parse(window.localStorage.getItem(key) ?? "null")

beforeEach(() => {
  clearAccountStorageLifecycles()
  __resetAccountStorageRegistryForTesting()
  window.localStorage.clear()
  getStore().reset()
})

describe("favorites", () => {
  it("toggles an entry, keeping what its card needs once the source drops it", () => {
    getStore().toggleFavorite(entry("p1", { description: "Reads PDF", author: "Acme" }))
    expect(getStore().favorites).toEqual({
      "registry|p1": {
        source: "registry",
        id: "p1",
        name: "Plugin p1",
        description: "Reads PDF",
        author: "Acme",
        addedAt: expect.any(Number),
      },
    })
    getStore().toggleFavorite(entry("p1"))
    expect(getStore().favorites).toEqual({})
  })

  it("keeps one id from two sources apart", () => {
    getStore().toggleFavorite(entry("pdf"))
    getStore().toggleFavorite(entry("pdf", { source: "builtin" }))
    expect(favoriteKeys()).toEqual(["registry|pdf", "builtin|pdf"])
    getStore().removeFavorite("registry|pdf")
    expect(favoriteKeys()).toEqual(["builtin|pdf"])
  })
})

describe("dismissed recommendations", () => {
  it("dismisses by source and id, and restores only the keys asked for", () => {
    getStore().dismissRecommendation("registry|a")
    getStore().dismissRecommendation("registry|b")
    getStore().restoreRecommendations(["registry|a"])
    expect(getStore().dismissedRecommendations).toEqual({ "registry|b": true })
  })
})

describe("account switch", () => {
  it("gives each account its own marks and none to the signed-out state", () => {
    activateAccountStorageLifecycles("alice")
    getStore().toggleFavorite(entry("pdf"))
    getStore().dismissRecommendation("registry|chat")
    getStore().addToComparison("pdf")

    activateAccountStorageLifecycles("bob")
    expect(getStore()).toMatchObject({
      favorites: {},
      dismissedRecommendations: {},
      comparisonIds: [],
    })
    getStore().toggleFavorite(entry("notes"))

    clearAccountStorageLifecycles()
    expect(getStore().favorites).toEqual({})

    activateAccountStorageLifecycles("alice")
    expect(favoriteKeys()).toEqual(["registry|pdf"])
    expect(getStore().dismissedRecommendations).toEqual({ "registry|chat": true })

    activateAccountStorageLifecycles("bob")
    expect(favoriteKeys()).toEqual(["registry|notes"])
  })

  it("writes the account's bucket only, and deleting the account removes it", () => {
    activateAccountStorageLifecycles("alice")
    getStore().toggleFavorite(entry("pdf"))
    flushPendingPersistWrites()
    const bucket = "cognia-account-alice:plugin-marketplace"
    expect(Object.keys(stored(bucket).state.favorites)).toEqual(["registry|pdf"])
    expect(stored("cognia-plugin-marketplace").state.favorites).toEqual({})

    activateAccountStorageLifecycles("bob")
    purgeAccountStorageLifecycles("alice")
    flushPendingPersistWrites()
    expect(stored(bucket)).toBeNull()
    activateAccountStorageLifecycles("alice")
    expect(getStore().favorites).toEqual({})
  })
})

describe("sourceState (marketplace mode)", () => {
  it("setRemoteMode marks mode=remote and stamps updatedAt", () => {
    getStore().setRemoteMode()
    expect(getStore().sourceState.mode).toBe("remote")
    expect(getStore().sourceState.updatedAt).toBeTruthy()
  })

  it("setFallbackMode records the failure category and redacts sensitive tokens", () => {
    getStore().setFallbackMode("auth", "request failed with Bearer sk-very-secret-1234567890")
    const src = getStore().sourceState
    expect(src.mode).toBe("degraded")
    expect(src.lastFailureCategory).toBe("auth")
    expect(src.lastErrorMessage).toContain("Bearer [redacted]")
    expect(src.lastErrorMessage).not.toContain("sk-very-secret")
  })

  it("setFallbackMode handles a missing message without throwing", () => {
    getStore().setFallbackMode("network")
    expect(getStore().sourceState.lastErrorMessage).toBe("")
  })

  it("setDemoMode clears the prior failure category", () => {
    getStore().setFallbackMode("rate_limit", "throttled")
    getStore().setDemoMode("entering demo")
    const src = getStore().sourceState
    expect(src.mode).toBe("demo")
    expect(src.lastFailureCategory).toBeUndefined()
    expect(src.lastErrorMessage).toContain("entering demo")
  })
})

describe("diagnostics", () => {
  it("recordDiagnostic prepends an entry and updates latestDiagnostic", () => {
    getStore().setRemoteMode()
    getStore().recordDiagnostic({
      operation: "search",
      category: "network",
      retryable: true,
      message: "timeout",
    })
    expect(getStore().diagnostics).toHaveLength(1)
    expect(getStore().latestDiagnostic?.operation).toBe("search")
    expect(getStore().latestDiagnostic?.sourceMode).toBe("remote")
  })

  it("recordDiagnostic redacts api keys in the recorded message", () => {
    getStore().recordDiagnostic({
      operation: "install",
      category: "auth",
      retryable: false,
      message: "auth failed api_key=hunter2hunter2",
    })
    expect(getStore().diagnostics[0].message).toContain("[redacted]")
  })

  it("caps the diagnostics log at MAX_DIAGNOSTICS (100)", () => {
    for (let i = 0; i < 150; i++) {
      getStore().recordDiagnostic({
        operation: "search",
        category: "network",
        retryable: true,
        message: `event-${i}`,
      })
    }
    expect(getStore().diagnostics).toHaveLength(100)
    // Newest first.
    expect(getStore().diagnostics[0].message).toBe("event-149")
  })

  it("clearDiagnostics empties the log and latestDiagnostic", () => {
    getStore().recordDiagnostic({
      operation: "search",
      category: "network",
      retryable: true,
      message: "x",
    })
    getStore().clearDiagnostics()
    expect(getStore().diagnostics).toEqual([])
    expect(getStore().latestDiagnostic).toBeUndefined()
  })
})

describe("comparison set", () => {
  it("addToComparison appends unique ids up to the 2-item cap", () => {
    getStore().addToComparison("a")
    getStore().addToComparison("b")
    expect(getStore().comparisonIds).toEqual(["a", "b"])
    getStore().addToComparison("c")
    expect(getStore().comparisonIds).toEqual(["a", "b"])
  })

  it("addToComparison ignores duplicate ids", () => {
    getStore().addToComparison("a")
    getStore().addToComparison("a")
    expect(getStore().comparisonIds).toEqual(["a"])
  })

  it("removeFromComparison drops a single id", () => {
    getStore().addToComparison("a")
    getStore().addToComparison("b")
    getStore().removeFromComparison("a")
    expect(getStore().comparisonIds).toEqual(["b"])
  })

  it("clearComparison empties the set and closes the panel", () => {
    getStore().addToComparison("a")
    getStore().setComparisonOpen(true)
    getStore().clearComparison()
    expect(getStore().comparisonIds).toEqual([])
    expect(getStore().comparisonOpen).toBe(false)
  })

  it("setComparisonOpen toggles the panel flag", () => {
    getStore().setComparisonOpen(true)
    expect(getStore().comparisonOpen).toBe(true)
    getStore().setComparisonOpen(false)
    expect(getStore().comparisonOpen).toBe(false)
  })
})

describe("persist options", () => {
  it("has no migrate step, so an older version falls back to the defaults", () => {
    const options = (
      usePluginMarketplaceStore as unknown as {
        persist: { getOptions: () => { migrate?: unknown; version: number } }
      }
    ).persist.getOptions()
    expect(options.version).toBe(3)
    expect(options.migrate).toBeUndefined()
  })
})

describe("persisted slice", () => {
  it("holds the person's marks and nothing else", () => {
    getStore().toggleFavorite(entry("a"))
    getStore().dismissRecommendation("registry|b")
    getStore().setFallbackMode("network", "boom")
    getStore().addToComparison("a")
    flushPendingPersistWrites()
    expect(stored("cognia-plugin-marketplace").state).toEqual({
      favorites: { "registry|a": expect.objectContaining({ id: "a" }) },
      dismissedRecommendations: { "registry|b": true },
    })
  })

  it("drops malformed favorites, so none can reach the view", () => {
    const good = { source: "registry", id: "ok", name: "Ok", addedAt: 5 }
    const bucket = {
      state: {
        favorites: {
          p1: true,
          "registry|nameless": { source: "registry", id: "nameless" },
          "registry|other": good,
          "registry|ok": good,
        },
        dismissedRecommendations: null,
      },
      version: 3,
    }
    window.localStorage.setItem("cognia-account-alice:plugin-marketplace", JSON.stringify(bucket))
    activateAccountStorageLifecycles("alice")
    expect(getStore().favorites).toEqual({ "registry|ok": good })
    expect(getStore().dismissedRecommendations).toEqual({})

    window.localStorage.setItem("cognia-plugin-marketplace", JSON.stringify(bucket))
    clearAccountStorageLifecycles()
    void usePluginMarketplaceStore.persist.rehydrate()
    expect(getStore().favorites).toEqual({ "registry|ok": good })
  })
})

describe("reset()", () => {
  it("returns every slice to its default", () => {
    getStore().toggleFavorite(entry("p1"))
    getStore().dismissRecommendation("registry|p2")
    getStore().setFallbackMode("network", "boom")
    getStore().addToComparison("p1")

    getStore().reset()

    expect(getStore()).toMatchObject({
      favorites: {},
      dismissedRecommendations: {},
      comparisonIds: [],
      comparisonOpen: false,
      diagnostics: [],
    })
    expect(getStore().sourceState.mode).toBe("remote")
  })
})
