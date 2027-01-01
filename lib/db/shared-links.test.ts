/** @jest-environment jsdom */
// Coverage for the share-link local-mirror CRUD layer.

import {
  recordSharedLink,
  listSharedLinks,
  listSharedLinkSummaries,
  listSharedLinksForSession,
  getSharedLinkByCode,
  markSharedLinkRevoked,
  recordDirectRevoke,
  updateSharedLinkExpiry,
  deleteSharedLink,
  mayStillBeActive,
  pruneExpiredSharedLinks,
  type SharedLinkRow,
} from "./shared-links"
import {
  activateAccountDatabase,
  captureDatabaseScope,
  clearAccountDatabaseSelection,
  DatabaseScopeChangedError,
  getDb,
} from "./schema"
import { createRecreatedDbTestFixture } from "./test-fixture"

const dbFixture = createRecreatedDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  await getDb().sharedLinks.clear()
})
afterAll(dbFixture.dispose)

function input(code: string, partial: Partial<SharedLinkRow> = {}) {
  return {
    code,
    kind: "chat-html" as const,
    url: `https://share.example/v/${code}#k=abc`,
    createdAt: Date.now(),
    burnAfterRead: false,
    hasPassphrase: false,
    ...partial,
  }
}

describe("recordSharedLink", () => {
  it("inserts a row with a generated id and defaults revoked to false", async () => {
    const row = await recordSharedLink(input("AAA"))
    expect(row.id).toMatch(/^sl_/)
    expect(row.revoked).toBe(false)
    expect(await getSharedLinkByCode("AAA")).toMatchObject({ code: "AAA", revoked: false })
  })

  it("persists only secret references while hydrating the public row", async () => {
    await recordSharedLink(input("SEC", { ownerToken: "owner-secret" }))

    const persisted = await getDb().sharedLinks.where("code").equals("SEC").first()
    expect(persisted?.url).toBe("https://share.example/v/SEC")
    expect(persisted?.ownerToken).toBeUndefined()
    expect(persisted?.secretRefs).toEqual({
      urlFragment: expect.any(String),
      ownerToken: expect.any(String),
    })

    const hydrated = await getSharedLinkByCode("SEC")
    expect(hydrated).toMatchObject({
      url: "https://share.example/v/SEC#k=abc",
      ownerToken: "owner-secret",
    })
    expect(hydrated?.secretRefs).toBeUndefined()
  })

  it("rejects writing into a newly activated account database when the pinned scope changed", async () => {
    const scope = captureDatabaseScope()
    activateAccountDatabase("acct-other-share-test")
    try {
      await expect(
        recordSharedLink(input("CROSS", { ownerToken: "secret-a" }), scope)
      ).rejects.toBeInstanceOf(DatabaseScopeChangedError)
      expect(await getSharedLinkByCode("CROSS")).toBeUndefined()
    } finally {
      clearAccountDatabaseSelection()
    }
  })
})

describe("file shares (ADR-0222)", () => {
  it("keeps the file summary and source conversation", async () => {
    const files = [{ path: "/workspace/a.pdf", size: 3, sha256: "ab".repeat(32) }]
    await recordSharedLink(input("FILES", { files, sessionId: "s1" }))
    expect(await getSharedLinkByCode("FILES")).toMatchObject({ files, sessionId: "s1" })
  })

  it("stores no empty file list", async () => {
    await recordSharedLink(input("NOFILES", { files: [] }))
    const persisted = await getDb().sharedLinks.where("code").equals("NOFILES").first()
    expect(persisted).not.toHaveProperty("files")
    expect(persisted).not.toHaveProperty("sessionId")
  })

  it("lists the links made from one conversation", async () => {
    await recordSharedLink(input("A1", { sessionId: "s1", createdAt: 1 }))
    await recordSharedLink(input("A2", { sessionId: "s1", createdAt: 2 }))
    await recordSharedLink(input("B1", { sessionId: "s2" }))
    await recordSharedLink(input("A3", { sessionId: "s1", revoked: true }))
    expect((await listSharedLinksForSession("s1")).map((row) => row.code)).toEqual(["A2", "A1"])
    expect(
      (await listSharedLinksForSession("s1", { includeRevoked: true })).map((row) => row.code)
    ).toContain("A3")
  })
})

describe("listSharedLinks", () => {
  it("returns newest-first and hides revoked rows by default", async () => {
    await recordSharedLink(input("OLD", { createdAt: 1 }))
    await recordSharedLink(input("NEW", { createdAt: 2 }))
    await recordSharedLink(input("GONE", { createdAt: 3, revoked: true }))

    const visible = await listSharedLinks()
    expect(visible.map((r) => r.code)).toEqual(["NEW", "OLD"])

    const all = await listSharedLinks({ includeRevoked: true })
    expect(all.map((r) => r.code)).toEqual(["GONE", "NEW", "OLD"])
  })
})

describe("secrets are read per link, not per list (P09)", () => {
  async function withCountingKeyring(
    run: (mod: typeof import("./shared-links"), load: jest.Mock) => Promise<void>
  ) {
    const actualSchema = await import("./schema")
    const saved = new Map<string, string>()
    const load = jest.fn(async (k: string) => saved.get(k) ?? null)
    await jest.isolateModulesAsync(async () => {
      jest.doMock("./schema", () => actualSchema)
      jest.doMock("@/lib/credentials/keyring-store", () => ({
        createKeyringStore: () => ({
          isPersistent: () => true,
          save: async (k: string, v: string) => void saved.set(k, v),
          load,
          delete: async (k: string) => void saved.delete(k),
        }),
      }))
      try {
        await run(await import("./shared-links"), load)
      } finally {
        jest.dontMock("@/lib/credentials/keyring-store")
        jest.dontMock("./schema")
      }
    })
  }

  it("lists summaries and a conversation's links without the keyring", async () => {
    await withCountingKeyring(async (mod, load) => {
      for (let i = 0; i < 5; i += 1) {
        await mod.recordSharedLink(
          input(`L${i}`, { createdAt: i, ownerToken: "tok", sessionId: i % 2 ? "odd" : "even" })
        )
      }
      const page = await mod.listSharedLinkSummaries({ limit: 2 })
      expect(page.map((row) => row.code)).toEqual(["L4", "L3"])
      expect(page[0]).toMatchObject({ publicUrl: "https://share.example/v/L4" })
      for (const secret of ["url", "ownerToken", "secretRefs"]) {
        expect(page[0]).not.toHaveProperty(secret)
      }
      expect((await mod.listSharedLinksForSession("odd")).map((r) => r.code)).toEqual(["L3", "L1"])
      expect(load).not.toHaveBeenCalled()

      expect((await mod.getSharedLinkByCode("L4"))?.url).toBe("https://share.example/v/L4#k=abc")
      expect(load).toHaveBeenCalledTimes(2)
    })
  })

  it("reads one page of a plugin's 10,000 links, and no key (K07)", async () => {
    await withCountingKeyring(async (mod, load) => {
      await getDb().sharedLinks.bulkAdd(
        Array.from({ length: 10_000 }, (_, i) => ({
          ...input("K" + i, { createdAt: i, ownerScope: "plugin:mine" }),
          id: "sl_" + i,
          revoked: false,
          secretRefs: { urlFragment: `sl_${i}:url-fragment`, ownerToken: `sl_${i}:owner-token` },
        }))
      )
      const where = jest.fn((row: { ownerScope?: string }) => row.ownerScope === "plugin:mine")
      const page = await mod.listSharedLinkSummaries({ limit: 51, where })
      expect(page[0]?.code).toBe("K9999")
      expect(page).toHaveLength(51)
      expect(where).toHaveBeenCalledTimes(51)
      const next = await mod.listSharedLinkSummaries({ limit: 51, where, before: page[49] })
      expect(next[0]?.code).toBe("K9949")
      expect(where.mock.calls.length).toBeLessThanOrEqual(103)
      expect(load).not.toHaveBeenCalled()
    })
  })

  it("reads only the secrets of the rows a filter keeps", async () => {
    await withCountingKeyring(async (mod, load) => {
      await mod.recordSharedLink(input("MINE", { ownerScope: "plugin:a", ownerToken: "t" }))
      await mod.recordSharedLink(input("OTHER", { ownerScope: "plugin:b", ownerToken: "t" }))
      const rows = await mod.listSharedLinks({ where: (row) => row.ownerScope === "plugin:a" })
      expect(rows).toMatchObject([{ code: "MINE", url: expect.stringContaining("#k=abc") }])
      expect(load).toHaveBeenCalledTimes(2)
    })
  })

  it("strips the key from a row stored before secrets moved to the keyring", async () => {
    await getDb().sharedLinks.put({
      ...input("OLDROW"),
      id: "sl_old",
      ownerToken: "tok",
      revoked: false,
    })
    const [row] = await listSharedLinkSummaries()
    expect(JSON.stringify(row)).not.toMatch(/k=abc|tok/)
  })
})

describe("markSharedLinkRevoked / deleteSharedLink", () => {
  it("flips the revoke flag", async () => {
    await recordSharedLink(input("X"))
    await markSharedLinkRevoked("X")
    expect((await getSharedLinkByCode("X"))?.revoked).toBe(true)
  })

  it("returns the single winning revoke and distinguishes links outside the mirror", async () => {
    await recordSharedLink(input("X"))
    const results = await Promise.all([markSharedLinkRevoked("X"), markSharedLinkRevoked("X")])
    expect(results.sort()).toEqual(["already-revoked", "revoked"])
    expect(await markSharedLinkRevoked("missing")).toBe("missing")
  })

  it("keeps a direct revoke receipt outside the mirror and isolated to its endpoint and database", async () => {
    const first = "https://share.example"
    const revoke = () => recordDirectRevoke(captureDatabaseScope(), first, "direct")
    expect((await Promise.all([revoke(), revoke()])).sort()).toEqual(["already-revoked", "revoked"])
    expect(await getSharedLinkByCode("direct")).toBeUndefined()
    expect(await listSharedLinks({ includeRevoked: true })).toEqual([])
    expect(await listSharedLinkSummaries({ includeRevoked: true })).toEqual([])
    expect(await recordDirectRevoke(captureDatabaseScope(), first + "/team", "direct")).toBe(
      "revoked"
    )
    activateAccountDatabase("acct-other-direct-share")
    try {
      await getDb().sharedLinks.clear()
      expect(await revoke()).toBe("revoked")
    } finally {
      clearAccountDatabaseSelection()
    }
    expect(await revoke()).toBe("already-revoked")
    const receipt = Object.keys(localStorage).find((key) =>
      key.endsWith(":direct-share-revocations")
    )
    expect(localStorage.getItem(receipt!)).toMatch(/^[0-9a-f]{64}(?:\n[0-9a-f]{64})*$/)
  })

  it.each(["getItem", "setItem"] as const)(
    "remembers a direct revoke when %s fails and flushes it once storage recovers",
    async (method) => {
      const revoke = (code: string) =>
        recordDirectRevoke(captureDatabaseScope(), "https://share.example", code)
      const code = `offline-${method}`
      const existing = `online-${method}`
      expect(await revoke(existing)).toBe("revoked")
      const denied = jest.spyOn(Storage.prototype, method).mockImplementation(() => {
        throw new DOMException(
          "Unavailable",
          method === "getItem" ? "SecurityError" : "QuotaExceededError"
        )
      })
      try {
        expect(await revoke(existing)).toBe("already-revoked")
        expect((await Promise.all([revoke(code), revoke(code)])).sort()).toEqual([
          "already-revoked",
          "revoked",
        ])
      } finally {
        denied.mockRestore()
      }
      expect(await revoke(code)).toBe("already-revoked")
      activateAccountDatabase(`acct-receipts-${method}`)
      try {
        expect(await revoke(code)).toBe("revoked")
      } finally {
        clearAccountDatabaseSelection()
      }
      expect(await revoke(code)).toBe("already-revoked")
      expect(await revoke(existing)).toBe("already-revoked")
    }
  )

  it("keeps using a bounded runtime history while the browser blocks storage access", async () => {
    const storage = Object.getOwnPropertyDescriptor(window, "localStorage")!
    const blocked = jest.fn(() => {
      throw new DOMException("Disabled by browser", "SecurityError")
    })
    Object.defineProperty(window, "localStorage", { configurable: true, get: blocked })
    const revoke = (code: string) =>
      recordDirectRevoke(captureDatabaseScope(), "https://share.example", code)
    try {
      expect(await revoke("earliest")).toBe("revoked")
      expect(blocked).toHaveBeenCalled()
      await Promise.all(Array.from({ length: 256 }, (_, i) => revoke(`denied-${i}`)))
      expect(await revoke("denied-1")).toBe("already-revoked")
      expect(await revoke("earliest")).toBe("revoked")
    } finally {
      Object.defineProperty(window, "localStorage", storage)
    }
  })

  it("keeps a replacement row with a reused code live", async () => {
    const original = await recordSharedLink(input("REUSED"))
    await deleteSharedLink("REUSED")
    await recordSharedLink(input("REUSED"))
    expect(await markSharedLinkRevoked("REUSED", captureDatabaseScope(), original.id)).toBe(
      "missing"
    )
    expect((await getSharedLinkByCode("REUSED"))?.revoked).toBe(false)
  })

  it("deletes a row by code", async () => {
    await recordSharedLink(input("Y"))
    await deleteSharedLink("Y")
    expect(await getSharedLinkByCode("Y")).toBeUndefined()
  })
})

describe("updateSharedLinkExpiry", () => {
  it("updates the cached expiry for a code", async () => {
    await recordSharedLink(input("Z", { expiresAt: 1000 }))
    await updateSharedLinkExpiry("Z", 9_000_000_000_000)
    expect((await getSharedLinkByCode("Z"))?.expiresAt).toBe(9_000_000_000_000)
  })
})

describe("pruneExpiredSharedLinks", () => {
  it("removes only rows whose expiry is in the past", async () => {
    await recordSharedLink(input("EXPIRED", { expiresAt: 1000 }))
    await recordSharedLink(input("LIVE", { expiresAt: 9_000_000_000_000 }))
    await recordSharedLink(input("FOREVER")) // no expiresAt

    const removed = await pruneExpiredSharedLinks(2000)
    expect(removed).toBe(1)
    expect((await listSharedLinks()).map((r) => r.code).sort()).toEqual(["FOREVER", "LIVE"])
  })
})

describe("legacy secret migration concurrency (A05)", () => {
  it("preserves a concurrent revocation landed while migrating legacy secrets", async () => {
    const saved = new Map<string, string>()
    let releaseSave!: () => void
    const saveStarted = new Promise<void>((resolve) => {
      releaseSave = resolve
    })
    let allowContinue!: () => void
    const gate = new Promise<void>((resolve) => {
      allowContinue = resolve
    })

    const actualSchema = await import("./schema")
    await jest.isolateModulesAsync(async () => {
      jest.doMock("./schema", () => actualSchema)
      jest.doMock("@/lib/credentials/keyring-store", () => ({
        createKeyringStore: () => ({
          isPersistent: () => true,
          save: async (k: string, v: string) => {
            saved.set(k, v)
            releaseSave()
            await gate
          },
          load: async (k: string) => saved.get(k) ?? null,
          delete: async (k: string) => {
            saved.delete(k)
          },
        }),
      }))

      const mod = await import("./shared-links")
      await actualSchema.getDb().sharedLinks.put({
        id: "sl_legacy_race",
        code: "LEGRACE",
        kind: "chat-html",
        url: "https://share.example/share/view?c=LEGRACE#k=secret",
        createdAt: 1000,
        burnAfterRead: false,
        hasPassphrase: false,
        ownerToken: "tok-legacy",
        revoked: false,
      })

      const hydratePromise = mod.getSharedLinkByCode("LEGRACE")
      await saveStarted
      await mod.markSharedLinkRevoked("LEGRACE")
      allowContinue()
      await hydratePromise

      const stored = await actualSchema.getDb().sharedLinks.get("sl_legacy_race")
      expect(stored?.revoked).toBe(true)
      expect(stored?.url).toBe("https://share.example/share/view?c=LEGRACE")
      expect(stored?.ownerToken).toBeUndefined()
      expect(stored?.secretRefs?.urlFragment).toMatch(/^sl_legacy_race:[^:]+:url-fragment$/)
      jest.dontMock("@/lib/credentials/keyring-store")
      jest.dontMock("./schema")
    })
  })

  it("does not delete committed keyring secrets when a racing second reader fails mid-migration (A05)", async () => {
    const saved = new Map<string, string>()
    let ownerSaveCalls = 0
    let releaseFirstOwnerSave!: () => void
    const firstOwnerSaved = new Promise<void>((resolve) => {
      releaseFirstOwnerSave = resolve
    })
    let allowSecondOwnerFail!: () => void
    const failSecondGate = new Promise<void>((resolve) => {
      allowSecondOwnerFail = resolve
    })

    const actualSchema = await import("./schema")
    await jest.isolateModulesAsync(async () => {
      jest.doMock("./schema", () => actualSchema)
      jest.doMock("@/lib/credentials/keyring-store", () => ({
        createKeyringStore: () => ({
          isPersistent: () => true,
          save: async (k: string, v: string) => {
            if (k.endsWith(":owner-token")) {
              ownerSaveCalls += 1
              if (ownerSaveCalls === 1) {
                saved.set(k, v)
                releaseFirstOwnerSave()
                return
              }
              await failSecondGate
              throw new Error("transient keyring write error")
            }
            saved.set(k, v)
          },
          load: async (k: string) => saved.get(k) ?? null,
          delete: async (k: string) => {
            saved.delete(k)
          },
        }),
      }))

      const mod = await import("./shared-links")
      await actualSchema.getDb().sharedLinks.put({
        id: "sl_two_readers",
        code: "TWOREAD",
        kind: "chat-html",
        url: "https://share.example/share/view?c=TWOREAD#k=keep-me",
        createdAt: 1000,
        burnAfterRead: false,
        hasPassphrase: false,
        ownerToken: "tok-keep",
        revoked: false,
      })

      const readerA = mod.getSharedLinkByCode("TWOREAD")
      const readerB = mod.getSharedLinkByCode("TWOREAD")
      await firstOwnerSaved
      await readerA
      allowSecondOwnerFail()
      await readerB

      // Reader B's catch cleanup must NOT have wiped Reader A's committed fragment.
      const rehydrated = await mod.getSharedLinkByCode("TWOREAD")
      expect(rehydrated?.url).toBe("https://share.example/share/view?c=TWOREAD#k=keep-me")
      expect(rehydrated?.ownerToken).toBe("tok-keep")
      jest.dontMock("@/lib/credentials/keyring-store")
      jest.dontMock("./schema")
    })
  })

  it("keeps saved secrets when IndexedDB read fails during migration cleanup (F07)", async () => {
    const saved = new Map<string, string>()
    const deleted: string[] = []
    const actualSchema = await import("./schema")
    await jest.isolateModulesAsync(async () => {
      jest.doMock("./schema", () => actualSchema)
      jest.doMock("@/lib/credentials/keyring-store", () => ({
        createKeyringStore: () => ({
          isPersistent: () => true,
          save: async (k: string, v: string) => {
            saved.set(k, v)
          },
          load: async (k: string) => saved.get(k) ?? null,
          delete: async (k: string) => {
            deleted.push(k)
            saved.delete(k)
          },
        }),
      }))

      const mod = await import("./shared-links")
      await actualSchema.getDb().sharedLinks.put({
        id: "sl_idb_err",
        code: "IDBERR",
        kind: "chat-html",
        url: "https://share.example/share/view?c=IDBERR#k=keep-secret",
        createdAt: 1000,
        burnAfterRead: false,
        hasPassphrase: false,
        ownerToken: "tok-idb-err",
        revoked: false,
      })

      const db = actualSchema.getDb()
      const origWhere = db.sharedLinks.where.bind(db.sharedLinks)
      let modifyFailed = false
      const whereSpy = jest.spyOn(db.sharedLinks, "where").mockImplementation(((index: string) => {
        const clause = origWhere(index as never)
        if (index === "id" && !modifyFailed) {
          modifyFailed = true
          return {
            equals: () => ({
              and: () => ({
                modify: async () => {
                  throw new Error("IndexedDB transient error")
                },
              }),
            }),
          } as never
        }
        return clause
      }) as never)
      const getSpy = jest
        .spyOn(db.sharedLinks, "get")
        .mockRejectedValueOnce(new Error("IndexedDB read failed"))

      try {
        await mod.getSharedLinkByCode("IDBERR")
        expect(deleted).toEqual([])
        expect(saved.size).toBe(2)
      } finally {
        whereSpy.mockRestore()
        getSpy.mockRestore()
        jest.dontMock("@/lib/credentials/keyring-store")
        jest.dontMock("./schema")
      }
    })
  })

  it("isolates concurrent migrations with distinct refs so a failing reader cannot delete a pending winner's keys (F07)", async () => {
    const saved = new Map<string, string>()
    let ownerCalls = 0
    let allowWinnerOwnerSave!: () => void
    const winnerOwnerGate = new Promise<void>((resolve) => {
      allowWinnerOwnerSave = resolve
    })
    let winnerFragmentSaved!: () => void
    const winnerFragmentReady = new Promise<void>((resolve) => {
      winnerFragmentSaved = resolve
    })

    const actualSchema = await import("./schema")
    await jest.isolateModulesAsync(async () => {
      jest.doMock("./schema", () => actualSchema)
      jest.doMock("@/lib/credentials/keyring-store", () => ({
        createKeyringStore: () => ({
          isPersistent: () => true,
          save: async (k: string, v: string) => {
            if (k.endsWith(":url-fragment")) {
              saved.set(k, v)
              winnerFragmentSaved()
              return
            }
            if (k.endsWith(":owner-token")) {
              ownerCalls += 1
              if (ownerCalls === 1) {
                // Pause Reader A before committing to Dexie while Reader B fails and cleans up.
                await winnerOwnerGate
                saved.set(k, v)
                return
              }
              throw new Error("reader B failed before reader A committed")
            }
            saved.set(k, v)
          },
          load: async (k: string) => saved.get(k) ?? null,
          delete: async (k: string) => {
            saved.delete(k)
          },
        }),
      }))

      const mod = await import("./shared-links")
      await actualSchema.getDb().sharedLinks.put({
        id: "sl_concurrent_unique",
        code: "CONCUNIQ",
        kind: "chat-html",
        url: "https://share.example/share/view?c=CONCUNIQ#k=winner-frag",
        createdAt: 1000,
        burnAfterRead: false,
        hasPassphrase: false,
        ownerToken: "winner-tok",
        revoked: false,
      })

      const readerA = mod.getSharedLinkByCode("CONCUNIQ")
      await winnerFragmentReady
      // Reader B fails and cleans up its own refs BEFORE Reader A commits to Dexie.
      await mod.getSharedLinkByCode("CONCUNIQ")
      allowWinnerOwnerSave()
      await readerA

      const rehydrated = await mod.getSharedLinkByCode("CONCUNIQ")
      expect(rehydrated?.url).toBe("https://share.example/share/view?c=CONCUNIQ#k=winner-frag")
      expect(rehydrated?.ownerToken).toBe("winner-tok")
      jest.dontMock("@/lib/credentials/keyring-store")
      jest.dontMock("./schema")
    })
  })
})

describe("mayStillBeActive", () => {
  it("counts a link as over once revoked, expired, or gone from the server", () => {
    const row = (partial: Partial<SharedLinkRow>) =>
      mayStillBeActive(
        { id: "x", revoked: false, ...input("X", { expiresAt: 2000, ...partial }) },
        1000
      )
    expect(row({})).toBe(true)
    expect(row({ expiresAt: undefined })).toBe(true)
    expect(row({ expiresAt: 500 })).toBe(false)
    expect(row({ revoked: true })).toBe(false)
    expect(row({ remoteState: "unavailable" })).toBe(false)
    // Nobody can open it again, but what was opened may still download.
    expect(row({ remoteState: "exhausted" })).toBe(true)
    expect(row({ expiresAt: 500, renewal: { expiresAt: 3000, ttlSeconds: 3600 } })).toBe(true)
    expect(row({ expiresAt: 500, revokePending: true })).toBe(true)
  })
})

describe("lifecycle receipts (S05, S08, S11, S12)", () => {
  it("keeps an in-progress create in the management list without leaking recovery secrets", async () => {
    await recordSharedLink(input("DRAFT", { publication: "draft", ownerToken: "secret" }))
    const [draft] = await listSharedLinkSummaries()
    expect(draft.publication).toBe("draft")
    expect(draft).not.toHaveProperty("ownerToken")
    expect(draft.publicUrl).not.toContain("#")
    expect(await getSharedLinkByCode("DRAFT")).toMatchObject({ ownerToken: "secret" })
  })

  it("preserves pending work at the original expiry and merges newer receipts monotonically", async () => {
    const row = await recordSharedLink(input("RENEW", { expiresAt: 1000, ownerToken: "manage" }))
    const db = getDb()
    await db.sharedLinks.update(row.id, { renewal: { expiresAt: 8000, ttlSeconds: 7 } })
    await recordSharedLink(input("CANCEL", { expiresAt: 1000, revokePending: true }))
    expect(await pruneExpiredSharedLinks(2000)).toBe(0)
    await updateSharedLinkExpiry("RENEW", 8000)
    await updateSharedLinkExpiry("RENEW", 3000)
    expect(await getSharedLinkByCode("RENEW")).toMatchObject({
      expiresAt: 8000,
      ownerToken: "manage",
    })
    expect((await getSharedLinkByCode("RENEW"))?.renewal).toBeUndefined()
    expect(await pruneExpiredSharedLinks(9000)).toBe(1)
    expect((await getSharedLinkByCode("CANCEL"))?.revokePending).toBe(true)
  })

  it("never applies a delayed expiry receipt to a replacement row", async () => {
    const previous = await recordSharedLink(input("REUSED", { expiresAt: 1200 }))
    await deleteSharedLink("REUSED")
    await expect(updateSharedLinkExpiry("REUSED", 8000)).rejects.toThrow()
    await recordSharedLink(input("REUSED", { expiresAt: 2300 }))
    await expect(
      updateSharedLinkExpiry("REUSED", 8000, captureDatabaseScope(), previous.id)
    ).rejects.toThrow()
    expect((await getSharedLinkByCode("REUSED"))?.expiresAt).toBe(2300)
  })
})

it("checks the requested owner before loading a link's protected fields", async () => {
  await recordSharedLink(input("PRIVATE", { ownerScope: "plugin:mine", ownerToken: "token" }))
  const where = jest.fn((row: { ownerScope?: string }) => row.ownerScope === "plugin:other")
  expect(await getSharedLinkByCode("PRIVATE", where)).toBeUndefined()
  expect(where).toHaveBeenCalledWith(
    expect.objectContaining({ publicUrl: "https://share.example/v/PRIVATE" })
  )
  expect(where.mock.calls[0]![0]).not.toHaveProperty("ownerToken")
})

it("pages identical creation times by row ID without skipping or duplicating links (S22)", async () => {
  for (const id of ["aa", "ab", "ac", "ad", "ae"])
    await recordSharedLink(input("tie-" + id, { id, createdAt: 12345 }))
  const first = await listSharedLinkSummaries({ limit: 2 })
  const second = await listSharedLinkSummaries({ limit: 2, before: first[1] })
  const last = await listSharedLinkSummaries({ limit: 2, before: second[1] })
  expect([...first, ...second, ...last].map((row) => row.id)).toEqual([
    "ae",
    "ad",
    "ac",
    "ab",
    "aa",
  ])
})
