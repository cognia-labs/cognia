// Removal lists the plugin databases of the Host first and refuses without the list.
import "fake-indexeddb/auto"
import type { CompanionCredentialBook, CompanionHostRecord } from "./credential-book"
import {
  deleteHostDatabase,
  removeCompanionHost,
  type HostRemovalDependencies,
} from "./host-removal"
import { registerPendingAccountWriteFlusher } from "@/lib/accounts/pending-write-flush"
import Dexie from "dexie"
import {
  __enableDbRuntimeForTesting,
  activateAccountDatabase,
  activeDatabaseName,
  clearAccountDatabaseSelection,
  getDb,
} from "@/lib/db/schema"

const accountId = "local_acct_a"
const host = (hostId: string): CompanionHostRecord => ({
  hostId,
  accountNamespace: accountId,
  label: hostId,
  endpoints: { baseUrl: `https://${hostId}.local:7890` },
  tlsPin: `pin-${hostId}`,
  cursorNamespace: `${accountId}:${hostId}`,
  deviceId: `device-${hostId}`,
  deviceKeyThumbprint: `thumb-${hostId}`,
  serverVersion: "1.0.0",
  connection: { status: "online", generation: 0, lastOkAt: 1, lastErrorAt: null, lastError: null },
  createdAt: 1,
  updatedAt: 1,
})

function harness(
  options: {
    hosts?: string[]
    active?: string
    revokeFails?: boolean
    /** The runtime-target pointer, when it does not track the book's. */
    activeTargetId?: string
    /** Book records whose credential is gone from the Vault. */
    credentialless?: boolean
  } = {}
) {
  const hosts = (options.hosts ?? ["host-a", "host-b"]).map(host)
  let activeId = options.active ?? "host-a"
  const removed: string[] = []
  const switched: string[] = []
  const book = {
    list: async () => hosts.filter((item) => !removed.includes(item.hostId)),
    get: async ({ hostId }: { hostId: string }) =>
      hosts.find((item) => item.hostId === hostId) ?? null,
    getActive: async () => hosts.find((item) => item.hostId === activeId) ?? null,
    setActive: async ({ hostId }: { hostId: string }) => {
      activeId = hostId
    },
    clearActive: jest.fn(async () => {
      activeId = ""
    }),
    loadCredential: async () =>
      options.credentialless ? null : { devicePrivateKeyJwk: { kty: "EC", d: "secret" } },
    remove: async ({ hostId }: { hostId: string }) => {
      removed.push(hostId)
    },
  } as unknown as CompanionCredentialBook
  const dependencies: HostRemovalDependencies = {
    book,
    switchHost: async ({ hostId }) => {
      switched.push(hostId)
      activeId = hostId
    },
    switchWebStandalone: async () => {
      switched.push("web-standalone")
    },
    quiesceSoleMobile: jest.fn().mockResolvedValue(undefined),
    revoke: options.revokeFails
      ? jest.fn().mockRejectedValue(new Error("offline"))
      : jest.fn().mockResolvedValue({ kind: "revoked" }),
    activeRuntimeTargetId: jest.fn(async () => options.activeTargetId ?? activeId),
    deleteRuntimeTarget: jest.fn().mockResolvedValue(undefined),
    deleteActiveRuntimeTarget: jest.fn().mockResolvedValue(undefined),
    deleteDatabase: jest.fn().mockResolvedValue(undefined),
    databaseExists: jest.fn().mockResolvedValue(false),
    removeRecentAlias: jest.fn(),
    enterUnpaired: jest.fn().mockResolvedValue(undefined),
  }
  return { dependencies, removed, switched, active: () => activeId }
}

it.each(["paired", "orphan"])(
  "settles ownership when removal of a sole mobile %s stops after quiescing",
  async (mode) => {
    const { getSettledRuntimeTargetRevision } =
      await import("@/lib/runtime/runtime-target-lifecycle")
    const before = getSettledRuntimeTargetRevision()!
    const { dependencies } = harness({
      hosts: mode === "paired" ? ["host-a"] : [],
      activeTargetId: "host-a",
    })
    const revisions: (number | null)[] = []
    dependencies.deleteActiveRuntimeTarget = async () => {
      revisions.push(getSettledRuntimeTargetRevision())
      throw new Error("target removal failed")
    }
    await expect(
      removeCompanionHost(
        { localAccountId: accountId, hostId: "host-a", platform: "mobile" },
        dependencies
      )
    ).rejects.toThrow("target removal failed")
    expect(revisions).toEqual([null])
    expect(getSettledRuntimeTargetRevision()).toBe(before + 1)
    expect(dependencies.enterUnpaired).toHaveBeenCalledTimes(1)
    expect(dependencies.deleteDatabase).not.toHaveBeenCalled()
  }
)

it("leaves the revoked mobile target if a subscription fails to stop", async () => {
  const { dependencies } = harness({ hosts: ["host-a"], activeTargetId: "host-a" })
  dependencies.quiesceSoleMobile = jest.fn().mockRejectedValue(new Error("could not stop"))
  await expect(
    removeCompanionHost(
      { localAccountId: accountId, hostId: "host-a", platform: "mobile" },
      dependencies
    )
  ).rejects.toThrow("could not stop")
  expect(dependencies.enterUnpaired).toHaveBeenCalledTimes(1)
  expect(dependencies.deleteActiveRuntimeTarget).not.toHaveBeenCalled()
  expect(dependencies.deleteDatabase).not.toHaveBeenCalled()
})

it.each(["paired", "orphan"])(
  "flushes before deleting and deactivating a sole Mobile %s",
  async (mode) => {
    const { dependencies } = harness({
      hosts: mode === "paired" ? ["host-a"] : [],
      activeTargetId: "host-a",
    })
    const events: string[] = []
    dependencies.quiesceSoleMobile = async () => {
      events.push("quiesce")
    }
    dependencies.deleteDatabase = async () => {
      events.push("delete")
    }
    dependencies.enterUnpaired = async () => {
      events.push("unpaired")
    }
    const dispose = registerPendingAccountWriteFlusher(async () => {
      events.push("flush:start")
      await Promise.resolve()
      events.push("flush:end")
    })
    try {
      await removeCompanionHost(
        { localAccountId: accountId, hostId: "host-a", platform: "mobile" },
        dependencies
      )
      expect(events).toEqual([
        "quiesce",
        "flush:start",
        "flush:end",
        "delete",
        "delete",
        "delete",
        "unpaired",
      ])
    } finally {
      dispose()
    }
  }
)

it("requires an explicit fallback for active removal when alternatives exist", async () => {
  const { dependencies } = harness()
  await expect(
    removeCompanionHost(
      { localAccountId: accountId, hostId: "host-a", platform: "mobile" },
      dependencies
    )
  ).rejects.toThrow(/fallback Host is required/i)
  expect(dependencies.revoke).not.toHaveBeenCalled()
})

it("switches to the selected fallback before explicit revocation and cleanup", async () => {
  const { dependencies, removed, switched, active } = harness()
  await removeCompanionHost(
    { localAccountId: accountId, hostId: "host-a", fallbackHostId: "host-b", platform: "mobile" },
    dependencies
  )

  expect(switched).toEqual(["host-b"])
  expect(active()).toBe("host-b")
  expect(dependencies.revoke).toHaveBeenCalledWith(expect.objectContaining({ targetId: "host-a" }))
  expect(removed).toEqual(["host-a"])
  expect((dependencies.deleteDatabase as jest.Mock).mock.calls.map(([name]) => name)).toEqual([
    "cognia-account-local_acct_a-target-host-a",
    "cognia-account-local_acct_a-target-host-a-encrypted-v1",
    "cognia-account-local_acct_a-target-host-a-encrypted-v1-router-fusion-v1",
  ])
  expect(dependencies.removeRecentAlias).toHaveBeenCalledWith("https://host-a.local:7890")
})

describe("deleting the database that is still selected", () => {
  let stopRuntime: () => void
  beforeAll(() => {
    stopRuntime = __enableDbRuntimeForTesting()
  })
  afterAll(() => {
    clearAccountDatabaseSelection()
    stopRuntime()
  })

  it("is not undone by a page that keeps reading", async () => {
    activateAccountDatabase(accountId, "host-a")
    const name = activeDatabaseName()
    expect(name).toBe("cognia-account-local_acct_a-target-host-a-encrypted-v1")
    await getDb().open()

    let reading = true
    const reader = (async () => {
      while (reading) {
        await getDb()
          .sessions.count()
          .catch(() => 0)
        await new Promise((resolve) => setTimeout(resolve, 0))
      }
    })()
    try {
      await deleteHostDatabase(name)
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(await Dexie.exists(name)).toBe(false)
    } finally {
      reading = false
      await reader
    }
  })
})

it("keeps the book record when the removed Host's encrypted database survives", async () => {
  const { dependencies, removed } = harness()
  const encrypted = "cognia-account-local_acct_a-target-host-a-encrypted-v1"
  dependencies.databaseExists = jest.fn(async (name: string) => name === encrypted)

  await expect(
    removeCompanionHost(
      { localAccountId: accountId, hostId: "host-a", fallbackHostId: "host-b", platform: "mobile" },
      dependencies
    )
  ).rejects.toThrow(`Companion Host database deletion could not be verified: ${encrypted}`)
  expect(removed).toEqual([])
  expect(dependencies.removeRecentAlias).not.toHaveBeenCalled()
})

it("keeps every local record when remote revocation fails after fallback switching", async () => {
  const { dependencies, removed, active } = harness({ revokeFails: true })
  await expect(
    removeCompanionHost(
      { localAccountId: accountId, hostId: "host-a", fallbackHostId: "host-b", platform: "mobile" },
      dependencies
    )
  ).rejects.toThrow("offline")

  expect(active()).toBe("host-b")
  expect(removed).toEqual([])
  expect(dependencies.deleteRuntimeTarget).not.toHaveBeenCalled()
  expect(dependencies.deleteDatabase).not.toHaveBeenCalled()
})

it("retries only the still-paired Host after the switch to its successor landed", async () => {
  const { dependencies, removed, switched, active } = harness()
  const revoke = dependencies.revoke as jest.Mock
  revoke.mockRejectedValueOnce(new Error("Request timed out"))
  await expect(
    removeCompanionHost(
      { localAccountId: accountId, hostId: "host-a", fallbackHostId: "host-b", platform: "mobile" },
      dependencies
    )
  ).rejects.toThrow("Request timed out")
  expect(active()).toBe("host-b")
  expect(removed).toEqual([])

  // The retry names host-a again. It is no longer active, so nothing switches
  // and host-b, now in use, is left alone.
  await removeCompanionHost(
    { localAccountId: accountId, hostId: "host-a", platform: "mobile" },
    dependencies
  )

  expect(switched).toEqual(["host-b"])
  expect(active()).toBe("host-b")
  expect(revoke).toHaveBeenCalledTimes(2)
  expect(revoke).toHaveBeenLastCalledWith(expect.objectContaining({ targetId: "host-a" }))
  expect(removed).toEqual(["host-a"])
  expect(dependencies.deleteRuntimeTarget).toHaveBeenCalledWith(accountId, "host-a")
  expect(dependencies.deleteRuntimeTarget).not.toHaveBeenCalledWith(accountId, "host-b")
  expect(dependencies.quiesceSoleMobile).not.toHaveBeenCalled()
  expect(dependencies.enterUnpaired).not.toHaveBeenCalled()
})

it("keeps the sole mobile runner and subscriptions live when the Host is offline", async () => {
  const { dependencies, active } = harness({ hosts: ["host-a"], revokeFails: true })
  await expect(
    removeCompanionHost(
      { localAccountId: accountId, hostId: "host-a", platform: "mobile" },
      dependencies
    )
  ).rejects.toThrow("offline")
  expect(active()).toBe("host-a")
  expect(dependencies.quiesceSoleMobile).not.toHaveBeenCalled()
  expect(dependencies.deleteActiveRuntimeTarget).not.toHaveBeenCalled()
})

it("revokes the sole Mobile Host while active, then enters unpaired flow", async () => {
  const { dependencies } = harness({ hosts: ["host-a"] })
  await removeCompanionHost(
    { localAccountId: accountId, hostId: "host-a", platform: "mobile" },
    dependencies
  )

  expect(dependencies.quiesceSoleMobile).toHaveBeenCalled()
  expect(dependencies.deleteActiveRuntimeTarget).toHaveBeenCalledWith(accountId, "host-a")
  expect(dependencies.enterUnpaired).toHaveBeenCalled()
})

it("switches Web to standalone before revoking its sole Companion Host", async () => {
  const { dependencies, switched } = harness({ hosts: ["host-a"] })
  await removeCompanionHost(
    { localAccountId: accountId, hostId: "host-a", platform: "web" },
    dependencies
  )
  expect(switched).toEqual(["web-standalone"])
  expect(dependencies.deleteRuntimeTarget).toHaveBeenCalledWith(accountId, "host-a")
})

it("clears a runtime target whose book record is already gone", async () => {
  const { dependencies, removed, switched } = harness({ hosts: ["host-b"], active: "host-b" })

  await removeCompanionHost(
    { localAccountId: accountId, hostId: "orphan-host", platform: "web" },
    dependencies
  )

  // Nothing to revoke with, and nothing to revoke: the pairing that wrote this
  // row never completed. Refusing here left it listed in the Host picker with
  // no way out except deleting the row in devtools.
  expect(dependencies.revoke).not.toHaveBeenCalled()
  expect(dependencies.deleteRuntimeTarget).toHaveBeenCalledWith(accountId, "orphan-host")
  // Plaintext, the encrypted database the window ran against, and its Router +
  // Fusion ledger — each verified gone.
  const names = [
    "cognia-account-local_acct_a-target-orphan-host",
    "cognia-account-local_acct_a-target-orphan-host-encrypted-v1",
    "cognia-account-local_acct_a-target-orphan-host-encrypted-v1-router-fusion-v1",
  ]
  expect((dependencies.deleteDatabase as jest.Mock).mock.calls.map(([name]) => name)).toEqual(names)
  for (const name of names) expect(dependencies.databaseExists).toHaveBeenCalledWith(name)
  expect(removed).toEqual([])
  expect(switched).toEqual([])
})

it("moves Web off an orphaned target before clearing it when the pointer still names it", async () => {
  const { dependencies, switched } = harness({
    hosts: ["host-b"],
    active: "host-b",
    activeTargetId: "orphan-host",
  })

  await removeCompanionHost(
    { localAccountId: accountId, hostId: "orphan-host", platform: "web" },
    dependencies
  )

  expect(switched).toEqual(["web-standalone"])
  expect(dependencies.deleteRuntimeTarget).toHaveBeenCalledWith(accountId, "orphan-host")
})

it("quiesces Mobile and enters unpaired when the orphaned target is still active", async () => {
  const { dependencies } = harness({
    hosts: ["host-b"],
    active: "host-b",
    activeTargetId: "orphan-host",
  })

  await removeCompanionHost(
    { localAccountId: accountId, hostId: "orphan-host", platform: "mobile" },
    dependencies
  )

  expect(dependencies.quiesceSoleMobile).toHaveBeenCalledWith(accountId, "orphan-host")
  expect(dependencies.deleteActiveRuntimeTarget).toHaveBeenCalledWith(accountId, "orphan-host")
  expect(dependencies.enterUnpaired).toHaveBeenCalled()
})

it("refuses to report an orphan cleared when its target database survives", async () => {
  const { dependencies } = harness({ hosts: ["host-b"], active: "host-b" })
  dependencies.databaseExists = jest.fn().mockResolvedValue(true)

  await expect(
    removeCompanionHost(
      { localAccountId: accountId, hostId: "orphan-host", platform: "web" },
      dependencies
    )
  ).rejects.toThrow(/deletion could not be verified/i)
})

it("finishes removal locally when the record survives but its credential is gone", async () => {
  const { dependencies, removed, switched } = harness({
    hosts: ["host-a"],
    credentialless: true,
  })

  await removeCompanionHost(
    { localAccountId: accountId, hostId: "host-a", platform: "web" },
    dependencies
  )

  // A locked Vault throws instead of resolving null, so a null credential means
  // the secret is gone and remote revocation is impossible, not merely blocked.
  expect(switched).toEqual(["web-standalone"])
  expect(dependencies.revoke).not.toHaveBeenCalled()
  expect(dependencies.deleteRuntimeTarget).toHaveBeenCalledWith(accountId, "host-a")
  expect(removed).toEqual(["host-a"])
  expect(dependencies.removeRecentAlias).toHaveBeenCalledWith("https://host-a.local:7890")
})
