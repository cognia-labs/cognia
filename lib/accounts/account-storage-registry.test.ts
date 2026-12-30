/**
 * @jest-environment jsdom
 */
import {
  __resetAccountStorageRegistryForTesting,
  activeAccountStorageKey,
  activateAccountStorageLifecycle,
  activateAccountStorageLifecycles,
  clearAccountStorageLifecycles,
  purgeAccountStorageLifecycles,
  registerAccountStorageLifecycle,
} from "./account-storage-registry"

describe("account storage lifecycle registry", () => {
  beforeEach(() => {
    window.localStorage.clear()
    __resetAccountStorageRegistryForTesting(true)
  })

  afterEach(() => {
    __resetAccountStorageRegistryForTesting(true)
  })

  it("activates registered lifecycles, replays activation for late-loading stores, and clears on lock", () => {
    const events: string[] = []
    registerAccountStorageLifecycle({
      id: "early",
      activate: (id) => events.push(`early:activate:${id}`),
      clear: () => events.push("early:clear"),
    })

    activateAccountStorageLifecycles("acct_1")
    expect(events).toEqual(["early:activate:acct_1"])

    // Late-loaded store immediately catches up with the active account.
    registerAccountStorageLifecycle({
      id: "late",
      activate: (id) => events.push(`late:activate:${id}`),
      clear: () => events.push("late:clear"),
    })
    expect(events).toEqual(["early:activate:acct_1", "late:activate:acct_1"])

    clearAccountStorageLifecycles()
    expect(events).toEqual([
      "early:activate:acct_1",
      "late:activate:acct_1",
      "early:clear",
      "late:clear",
    ])
  })

  it("supports targeting one lifecycle id without touching others", () => {
    const events: string[] = []
    registerAccountStorageLifecycle({
      id: "plugin-store",
      activate: (id) => events.push(`plugin:${id}`),
    })
    registerAccountStorageLifecycle({
      id: "other",
      activate: (id) => events.push(`other:${id}`),
    })

    activateAccountStorageLifecycle("plugin-store", "acct_2")
    expect(events).toEqual(["plugin:acct_2"])
  })

  it("purges registered stores and sweeps per-account localStorage prefixes even for unloaded stores", () => {
    const purged: string[] = []
    registerAccountStorageLifecycle({
      id: "loaded",
      purge: (id) => purged.push(id),
    })

    // Also verify exact-key entries without a trailing colon (the real keys
    // written by artifact-store, agent-team-store, and project-editor-session-store).
    window.localStorage.setItem("cognia-artifacts:acct_drop", '{"state":{}}')
    window.localStorage.setItem("cognia-agent-teams:acct_drop", '{"state":{}}')
    window.localStorage.setItem("cognia-project-editor-sessions:acct_drop", '{"state":{}}')
    window.localStorage.setItem("cognia-artifacts:acct_keep", '{"state":{"keep":true}}')
    window.localStorage.setItem("cognia-account-acct_drop:plugins", "1")
    window.localStorage.setItem("cognia-artifacts:acct_drop:item", "2")
    window.localStorage.setItem("cognia-agent-teams:acct_drop:state", "3")
    window.localStorage.setItem("cognia-project-editor-sessions:acct_drop:s", "4")
    window.localStorage.setItem("cognia:plugin:account-storage:acct_drop:p1:k", "5")
    window.localStorage.setItem("cognia-account-acct_keep:plugins", "keep")
    window.localStorage.setItem("cognia.globalSearch.recentQueries", '["legacy"]')

    purgeAccountStorageLifecycles("acct_drop")

    expect(purged).toEqual(["acct_drop"])
    expect(window.localStorage.getItem("cognia-artifacts:acct_drop")).toBeNull()
    expect(window.localStorage.getItem("cognia-agent-teams:acct_drop")).toBeNull()
    expect(window.localStorage.getItem("cognia-project-editor-sessions:acct_drop")).toBeNull()
    expect(window.localStorage.getItem("cognia-artifacts:acct_keep")).toBe(
      '{"state":{"keep":true}}'
    )
    expect(window.localStorage.getItem("cognia-account-acct_drop:plugins")).toBeNull()
    expect(window.localStorage.getItem("cognia-artifacts:acct_drop:item")).toBeNull()
    expect(window.localStorage.getItem("cognia-agent-teams:acct_drop:state")).toBeNull()
    expect(window.localStorage.getItem("cognia-project-editor-sessions:acct_drop:s")).toBeNull()
    expect(window.localStorage.getItem("cognia:plugin:account-storage:acct_drop:p1:k")).toBeNull()
    expect(window.localStorage.getItem("cognia.globalSearch.recentQueries")).toBeNull()
    expect(window.localStorage.getItem("cognia-account-acct_keep:plugins")).toBe("keep")
  })

  it("invokes clear immediately for stores lazy-loaded after clearAccountStorageLifecycles (review R1-5)", () => {
    clearAccountStorageLifecycles()
    const clear = jest.fn()
    registerAccountStorageLifecycle({ id: "lazy-after-clear", clear })
    expect(clear).toHaveBeenCalledTimes(1)
  })
})

it("uses the mounted account for bucket cleanup without falling back after lock", () => {
  __resetAccountStorageRegistryForTesting()
  expect(activeAccountStorageKey("bucket")).toBe("bucket")
  activateAccountStorageLifecycles("one")
  expect(activeAccountStorageKey("bucket")).toBe("bucket:one")
  activateAccountStorageLifecycles("two")
  expect(activeAccountStorageKey("bucket")).toBe("bucket:two")
  clearAccountStorageLifecycles()
  expect(activeAccountStorageKey("bucket")).toBeUndefined()
  __resetAccountStorageRegistryForTesting()
})
