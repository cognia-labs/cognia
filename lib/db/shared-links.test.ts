// Coverage for the share-link local-mirror CRUD layer.

import {
  recordSharedLink,
  listSharedLinks,
  listSharedLinksForSession,
  getSharedLinkByCode,
  markSharedLinkRevoked,
  updateSharedLinkExpiry,
  deleteSharedLink,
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
import { createDbTestFixture } from "./test-fixture"

const dbFixture = createDbTestFixture()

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

describe("markSharedLinkRevoked / deleteSharedLink", () => {
  it("flips the revoke flag", async () => {
    await recordSharedLink(input("X"))
    await markSharedLinkRevoked("X")
    expect((await getSharedLinkByCode("X"))?.revoked).toBe(true)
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
      expect(stored?.secretRefs?.urlFragment).toBe("sl_legacy_race:url-fragment")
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
})
