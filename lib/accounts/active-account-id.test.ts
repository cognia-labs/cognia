/**
 * @jest-environment jsdom
 */
let mockDbName: string | (() => never) = "cognia-account-acct_1"
let mockSelectedDb: { name: string; isOpen: () => boolean } | null = null
let mockDbReads = 0

jest.mock("@/lib/db/schema", () => ({
  getDb: () => {
    mockDbReads += 1
    if (mockSelectedDb) return mockSelectedDb
    if (typeof mockDbName === "function") mockDbName()
    return { name: mockDbName }
  },
}))

import {
  DEFAULT_LOCAL_ACCOUNT_ID,
  getActiveAccountId,
  getOpenAccountDatabaseId,
  captureAccountScope,
  notifyAccountScopeChanged,
  subscribeAccountScopeChanged,
  AccountScopeChangedError,
} from "./active-account-id"

const originalEnv = process.env.COGNIA_LOCAL_ACCOUNT_ID

afterEach(() => {
  mockSelectedDb = null
  if (originalEnv === undefined) delete process.env.COGNIA_LOCAL_ACCOUNT_ID
  else process.env.COGNIA_LOCAL_ACCOUNT_ID = originalEnv
})

/** One BroadcastChannel implementation shared by every "window" of a test. */
function installBroadcast() {
  const open = new Set<FakeChannel>()
  class FakeChannel {
    onmessage: ((event: { data: unknown }) => void) | null = null
    constructor(readonly name: string) {
      open.add(this)
    }
    postMessage(data: unknown) {
      for (const other of open) {
        if (other !== this && other.name === this.name) other.onmessage?.({ data })
      }
    }
  }
  const previous = globalThis.BroadcastChannel
  globalThis.BroadcastChannel = FakeChannel as unknown as typeof BroadcastChannel
  return {
    open,
    restore: () => {
      globalThis.BroadcastChannel = previous
    },
  }
}

describe("account scope changes", () => {
  function loadWindow(): typeof import("./active-account-id") {
    let loaded!: typeof import("./active-account-id")
    jest.isolateModules(() => {
      loaded = jest.requireActual("./active-account-id")
    })
    return loaded
  }

  it("reach the other windows of the profile, once each (C08)", () => {
    const broadcast = installBroadcast()
    try {
      const here = loadWindow()
      const there = loadWindow()
      const heardHere = jest.fn()
      const heardThere = jest.fn()
      here.subscribeAccountScopeChanged(heardHere)
      const unsubscribe = there.subscribeAccountScopeChanged(heardThere)
      here.notifyAccountScopeChanged()
      expect(heardHere).toHaveBeenCalledTimes(1)
      expect(heardThere).toHaveBeenCalledTimes(1)
      unsubscribe()
      here.notifyAccountScopeChanged()
      expect(heardThere).toHaveBeenCalledTimes(1)
      expect(broadcast.open.size).toBe(2)
    } finally {
      broadcast.restore()
    }
  })

  it("still reach this window without a channel, past a listener that throws", () => {
    const heard = jest.fn()
    const unsubscribeBroken = subscribeAccountScopeChanged(() => {
      throw new Error("boom")
    })
    const unsubscribe = subscribeAccountScopeChanged(heard)
    notifyAccountScopeChanged()
    expect(heard).toHaveBeenCalledTimes(1)
    unsubscribe()
    unsubscribeBroken()
  })

  it("survive a page that may not open a channel", () => {
    const previous = globalThis.BroadcastChannel
    globalThis.BroadcastChannel = class {
      constructor() {
        throw new Error("opaque origin")
      }
    } as unknown as typeof BroadcastChannel
    try {
      const page = loadWindow()
      const heard = jest.fn()
      page.subscribeAccountScopeChanged(heard)
      page.notifyAccountScopeChanged()
      expect(heard).toHaveBeenCalledTimes(1)
    } finally {
      globalThis.BroadcastChannel = previous
    }
  })
})

describe("captureAccountScope", () => {
  it("rejects switching to another profile or reopening the same profile", () => {
    mockSelectedDb = { name: "cognia-account-acct_alpha", isOpen: () => true }
    const assertCurrent = captureAccountScope("acct_alpha")
    expect(assertCurrent).not.toThrow()
    mockSelectedDb = { name: "cognia-account-acct_beta", isOpen: () => true }
    expect(assertCurrent).toThrow(AccountScopeChangedError)
    expect(assertCurrent).toThrow("profile changed")
    mockSelectedDb = { name: "cognia-account-acct_alpha", isOpen: () => true }
    expect(assertCurrent).toThrow("profile changed")
  })

  it("rejects a closed scope without resolving and reopening the legacy database", () => {
    let open = true
    mockSelectedDb = { name: "cognia-account-acct_alpha", isOpen: () => open }
    const assertCurrent = captureAccountScope("acct_alpha")
    open = false
    const before = mockDbReads
    expect(assertCurrent).toThrow("profile changed")
    expect(mockDbReads).toBe(before)
  })
})

describe("getActiveAccountId", () => {
  it("reads the account out of the active database name", () => {
    mockDbName = "cognia-account-acct_1"
    expect(getActiveAccountId()).toBe("acct_1")
  })

  it("does not include the runtime target suffix in the account boundary", () => {
    mockDbName = "cognia-account-acct_1-target-headless_primary"
    expect(getActiveAccountId()).toBe("acct_1")
  })

  it("drops the encryption suffix, so an encrypted account keeps its real id", () => {
    mockDbName = "cognia-account-acct_1-encrypted-v1"
    expect(getActiveAccountId()).toBe("acct_1")
  })

  it("drops both the target and the encryption suffix", () => {
    mockDbName = "cognia-account-acct_1-target-headless_primary-encrypted-v1"
    expect(getActiveAccountId()).toBe("acct_1")
  })

  it("falls back to the default for a pre-multi-account database name", () => {
    mockDbName = "cognia"
    delete process.env.COGNIA_LOCAL_ACCOUNT_ID
    expect(getOpenAccountDatabaseId()).toBeNull()
    expect(getActiveAccountId()).toBe(DEFAULT_LOCAL_ACCOUNT_ID)
  })

  it("honours an explicit headless override", () => {
    mockDbName = "cognia"
    process.env.COGNIA_LOCAL_ACCOUNT_ID = "ci_account"
    expect(getActiveAccountId()).toBe("ci_account")
  })

  it("stays total when there is no database at all", () => {
    // SSR / static-export prerender: `getDb()` throws, and a persistence key
    // derivation must not become an exception because of it.
    mockDbName = () => {
      throw new Error("no indexeddb")
    }
    delete process.env.COGNIA_LOCAL_ACCOUNT_ID
    expect(getActiveAccountId()).toBe(DEFAULT_LOCAL_ACCOUNT_ID)
  })
})
