jest.mock("@/lib/collab/shared-session-access", () => {
  class SharedSessionAccessError extends Error {
    constructor(readonly reason: string) {
      super(reason)
    }
  }
  return { SharedSessionAccessError, assertSharedSessionFileShare: jest.fn() }
})
jest.mock("@/lib/share/client", () => ({ createShareLink: jest.fn() }))
jest.mock("./policy", () => ({
  ...jest.requireActual("./policy"),
  loadEffectiveFileSharingPolicy: jest.fn(),
}))

import { SharedSessionAccessError } from "@/lib/collab/shared-session-access"
import {
  activateAccountDatabase,
  clearAccountDatabaseSelection,
  DatabaseScopeChangedError,
} from "@/lib/db/schema"
import type { ShareFileCandidate } from "@/lib/share/file-selection"
import type { FileSpacePath } from "@/types/filespace"

import { DEFAULT_FILE_SHARING_POLICY } from "./policy"
import {
  assertFileShareRenewalAllowed,
  FileShareRefusedError,
  createFileShare,
  type CreateFileShareDeps,
} from "./share-files"

const PAYLOAD = {
  kind: "file-bundle" as const,
  mime: "application/json",
  data: "",
  encoding: "utf8" as const,
}

function candidate(path: string, sensitive = false): ShareFileCandidate {
  return {
    path: path as FileSpacePath,
    name: path.slice(path.lastIndexOf("/") + 1),
    mime: "text/plain",
    size: 3,
    sensitive,
    open: jest.fn(),
  }
}

const binding = {
  orgId: "org",
  workspaceId: "ws",
  sessionId: "remote",
  policyRevision: 1,
  syncCursor: 0,
}

function deps(overrides: Partial<CreateFileShareDeps> = {}): CreateFileShareDeps & {
  createShareLink: jest.Mock
  loadPolicy: jest.Mock
  authorizeSharedSession: jest.Mock
} {
  return {
    authorizeSharedSession: jest.fn(async () => null),
    loadPolicy: jest.fn(async () => ({
      policy: { ...DEFAULT_FILE_SHARING_POLICY, maxSnapshotTtlSeconds: 86_400 },
      local: DEFAULT_FILE_SHARING_POLICY,
    })),
    createShareLink: jest.fn(async () => ({ code: "c", url: "u" })),
    ...overrides,
  } as never
}

describe("createFileShare", () => {
  it("creates a share carrying the files and the source conversation", async () => {
    const d = deps()
    const file = candidate("/workspace/a.txt")
    await createFileShare(
      { payload: PAYLOAD, files: [file], ttlSeconds: 3600, session: { id: "s1" } },
      undefined,
      d
    )
    expect(d.authorizeSharedSession).toHaveBeenCalledWith({ id: "s1" })
    expect(d.createShareLink).toHaveBeenCalledWith(
      {
        payload: PAYLOAD,
        ttlSeconds: 3600,
        sessionId: "s1",
        files: [{ path: "/workspace/a.txt", name: "a.txt", mime: "text/plain", open: file.open }],
      },
      undefined
    )
  })

  it("checks policy for a transcript's own attachments too, after the picked files", async () => {
    const d = deps()
    const attachment = {
      path: "/attachments/big.png",
      name: "big.png",
      mime: "image/png",
      open: jest.fn(),
    }
    await createFileShare(
      {
        payload: PAYLOAD,
        files: [candidate("/workspace/a.txt")],
        attachments: [attachment],
        ttlSeconds: 3600,
      },
      undefined,
      d
    )
    expect(d.loadPolicy).toHaveBeenCalled()
    expect(d.createShareLink.mock.calls[0][0].files.map((f: { path: string }) => f.path)).toEqual([
      "/workspace/a.txt",
      "/attachments/big.png",
    ])
    d.loadPolicy.mockClear()
    await expect(
      createFileShare(
        { payload: PAYLOAD, files: [], attachments: [attachment], ttlSeconds: 86_401 },
        undefined,
        d
      )
    ).rejects.toMatchObject({ reason: "ttl-exceeds-policy" })
  })

  it("skips every file check for a share without files", async () => {
    const d = deps()
    await createFileShare({ payload: PAYLOAD, files: [] }, undefined, d)
    expect(d.loadPolicy).not.toHaveBeenCalled()
    expect(d.authorizeSharedSession).not.toHaveBeenCalled()
    expect(d.createShareLink).toHaveBeenCalled()
  })

  it("refuses a sensitive file the person did not confirm by path", async () => {
    const d = deps()
    const file = candidate("/workspace/.env", true)
    await expect(
      createFileShare({ payload: PAYLOAD, files: [file], ttlSeconds: 60 }, undefined, d)
    ).rejects.toMatchObject({ reason: "sensitive-not-confirmed" })
    await createFileShare(
      {
        payload: PAYLOAD,
        files: [file],
        ttlSeconds: 3600,
        confirmedSensitive: new Set(["/workspace/.env"]),
      },
      undefined,
      d
    )
    expect(d.createShareLink).toHaveBeenCalledTimes(1)
  })

  it("asks the plane about a shared conversation and uses the revision it named", async () => {
    const d = deps({
      authorizeSharedSession: jest.fn(async () => ({ orgId: "org", policyRevision: 7 })),
    })
    const session = { id: "s1", collaboration: binding }
    await createFileShare(
      { payload: PAYLOAD, files: [candidate("/uploads/a")], ttlSeconds: 3600, session },
      undefined,
      d
    )
    expect(d.loadPolicy).toHaveBeenCalledWith({ minOrgRevision: 7 })
  })

  it.each([
    ["forbidden", "shared-session-forbidden"],
    ["not_found", "shared-session-unavailable"],
  ])("maps a plane refusal (%s) and creates nothing", async (reason, expected) => {
    const d = deps({
      authorizeSharedSession: jest.fn(async () => {
        throw new SharedSessionAccessError(reason as never)
      }),
    })
    const error = await createFileShare(
      {
        payload: PAYLOAD,
        files: [candidate("/uploads/a")],
        ttlSeconds: 3600,
        session: { id: "s" },
      },
      undefined,
      d
    ).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(FileShareRefusedError)
    expect((error as FileShareRefusedError).reason).toBe(expected)
    expect(d.createShareLink).not.toHaveBeenCalled()
  })

  it("refuses what the effective policy forbids", async () => {
    const d = deps()
    await expect(
      createFileShare(
        { payload: PAYLOAD, files: [candidate("/a")], ttlSeconds: 86_401 },
        undefined,
        d
      )
    ).rejects.toMatchObject({ reason: "ttl-exceeds-policy" })
    d.loadPolicy.mockResolvedValueOnce({
      policy: { ...DEFAULT_FILE_SHARING_POLICY, allowPublicSnapshots: false },
      local: DEFAULT_FILE_SHARING_POLICY,
    })
    await expect(
      createFileShare({ payload: PAYLOAD, files: [candidate("/a")], ttlSeconds: 60 }, undefined, d)
    ).rejects.toMatchObject({ reason: "public-snapshots-disabled" })
    expect(d.createShareLink).not.toHaveBeenCalled()
  })

  describe("remembers the conversations of the files it carries (S07)", () => {
    const from = (path: string, sourceSessionIds: string[]) => ({
      ...candidate(path),
      sourceSessionIds,
    })
    const created = async (input: Partial<Parameters<typeof createFileShare>[0]>) => {
      const d = deps()
      await createFileShare(
        { payload: PAYLOAD, files: [], ttlSeconds: 3600, ...input },
        undefined,
        d
      )
      const { sessionId, sessionIds } = d.createShareLink.mock.calls[0][0]
      return { sessionId, sessionIds }
    }

    it("personal conversations too, though only organizations are asked", async () => {
      expect(await created({ files: [from("/a", ["mine"])], sessions: [] })).toEqual({
        sessionId: "mine",
        sessionIds: undefined,
      })
      expect(
        await created({
          files: [from("/a", ["mine"]), from("/b", ["shared:x", "mine"])],
          sessions: [{ id: "shared:x", collaboration: binding }],
        })
      ).toEqual({ sessionId: undefined, sessionIds: ["mine", "shared:x"] })
    })

    it("not those of files that were left out", async () => {
      expect(
        await created({
          files: [from("/a", ["mine"])],
          sessions: [{ id: "shared:x", collaboration: binding }],
        })
      ).toEqual({ sessionId: "mine", sessionIds: undefined })
    })

    it("the share's own conversations when files or media do not say", async () => {
      const sessions = [{ id: "s1" }, { id: "s2" }]
      expect((await created({ files: [candidate("/a")], sessions })).sessionIds).toEqual([
        "s1",
        "s2",
      ])
      expect(
        (await created({ files: [from("/a", ["mine"])], sessions, inlinedMediaCount: 1 }))
          .sessionIds
      ).toEqual(["s1", "s2"])
    })
  })

  it("records shared library item sources when candidates carry librarySource (G08)", async () => {
    const recordSharedItems = jest.fn(async () => undefined)
    const d = deps({ recordSharedItems })
    const file = {
      ...candidate("/artifacts/spec.md"),
      librarySource: { kind: "artifact" as const, sourceId: "a1", originSessionId: "s1" },
    }
    await createFileShare(
      { payload: PAYLOAD, files: [file], ttlSeconds: 3600, session: { id: "s1" } },
      undefined,
      d
    )
    expect(recordSharedItems).toHaveBeenCalledWith(
      [{ kind: "artifact", sourceId: "a1", originSessionId: "s1" }],
      "c"
    )
  })

  it("enforces file-sharing policy and session authorization for inlined small images identically to attachments (#6)", async () => {
    const d = deps({
      loadPolicy: jest.fn(async () => ({
        policy: { ...DEFAULT_FILE_SHARING_POLICY, allowPublicSnapshots: false },
        local: DEFAULT_FILE_SHARING_POLICY,
      })),
    })
    const session = { id: "s1", collaboration: binding }
    await expect(
      createFileShare(
        {
          payload: { ...PAYLOAD, kind: "chat-html" },
          files: [],
          attachments: [],
          inlinedMediaCount: 1,
          ttlSeconds: 3600,
          session,
        },
        undefined,
        d
      )
    ).rejects.toMatchObject({ reason: "public-snapshots-disabled" })
    expect(d.authorizeSharedSession).toHaveBeenCalledWith(session)
    expect(d.createShareLink).not.toHaveBeenCalled()

    // When allowed, records `hasFiles: true` so later renewal also re-checks file policy.
    const allowed = deps()
    await createFileShare(
      {
        payload: { ...PAYLOAD, kind: "chat-html" },
        files: [],
        attachments: [],
        inlinedMediaCount: 2,
        ttlSeconds: 3600,
        session: { id: "s1" },
      },
      undefined,
      allowed
    )
    expect(allowed.loadPolicy).toHaveBeenCalledWith({ refreshOrg: true })
    expect(allowed.createShareLink).toHaveBeenCalledWith(
      expect.objectContaining({ hasFiles: true, sessionId: "s1" }),
      undefined
    )
  })

  it("authorizes every source session and uses max policy revision or fresh org read in batch shares (#7)", async () => {
    const s1 = { id: "s1", collaboration: { ...binding, sessionId: "r1" } }
    const s2 = { id: "s2", collaboration: { ...binding, sessionId: "r2" } }
    const d = deps({
      authorizeSharedSession: jest
        .fn()
        .mockResolvedValueOnce({ orgId: "org", policyRevision: 4 })
        .mockResolvedValueOnce({ orgId: "org", policyRevision: 9 }),
    })
    const attachment = {
      path: "/attachments/big.png",
      name: "big.png",
      mime: "image/png",
      open: jest.fn(),
    }

    await createFileShare(
      {
        payload: { ...PAYLOAD, kind: "chat-animated" },
        sessions: [s1, s2],
        files: [],
        attachments: [attachment],
        ttlSeconds: 3600,
      },
      undefined,
      d
    )

    expect(d.authorizeSharedSession).toHaveBeenNthCalledWith(1, s1)
    expect(d.authorizeSharedSession).toHaveBeenNthCalledWith(2, s2)
    expect(d.loadPolicy).toHaveBeenCalledWith({ minOrgRevision: 9 })
    expect(d.createShareLink).toHaveBeenCalledWith(
      expect.objectContaining({ sessionIds: ["s1", "s2"] }),
      undefined
    )

    // Personal sessions with no shared revision force refreshOrg:true to defeat stale cache.
    const personalDeps = deps()
    await createFileShare(
      {
        payload: { ...PAYLOAD, kind: "chat-animated" },
        sessions: [{ id: "p1" }, { id: "p2" }],
        files: [],
        attachments: [attachment],
        ttlSeconds: 3600,
      },
      undefined,
      personalDeps
    )
    expect(personalDeps.loadPolicy).toHaveBeenCalledWith({ refreshOrg: true })
  })

  it("aborts before calling createShareLink if active account switches during policy authorization (#13)", async () => {
    const d = deps({
      authorizeSharedSession: jest.fn(async () => {
        activateAccountDatabase("acct-switched-during-file-policy")
        return { orgId: "org", policyRevision: 2 }
      }),
    })
    try {
      await expect(
        createFileShare(
          {
            payload: PAYLOAD,
            files: [candidate("/workspace/a.txt")],
            ttlSeconds: 3600,
            session: { id: "s1", collaboration: binding },
          },
          undefined,
          d
        )
      ).rejects.toBeInstanceOf(DatabaseScopeChangedError)
      expect(d.createShareLink).not.toHaveBeenCalled()
    } finally {
      clearAccountDatabaseSelection()
    }
  })
})

describe("assertFileShareRenewalAllowed (#8)", () => {
  it("skips policy checks for non-file links", async () => {
    const loadPolicy = jest.fn()
    await expect(
      assertFileShareRenewalAllowed({ kind: "chat-html" }, 7 * 86_400, { loadPolicy })
    ).resolves.toBeUndefined()
    expect(loadPolicy).not.toHaveBeenCalled()
  })

  it("refuses renewal when org disabled public file snapshots or TTL exceeds org ceiling", async () => {
    const loadPolicy = jest
      .fn()
      .mockResolvedValueOnce({
        policy: { ...DEFAULT_FILE_SHARING_POLICY, allowPublicSnapshots: false },
        local: DEFAULT_FILE_SHARING_POLICY,
      })
      .mockResolvedValueOnce({
        policy: { ...DEFAULT_FILE_SHARING_POLICY, maxSnapshotTtlSeconds: 86_400 },
        local: DEFAULT_FILE_SHARING_POLICY,
      })

    await expect(
      assertFileShareRenewalAllowed(
        { kind: "file-bundle", files: [{ path: "/a", size: 1, sha256: "aa" }] },
        7 * 86_400,
        { loadPolicy, getSessions: jest.fn(async () => []), authorizeSharedSession: jest.fn() }
      )
    ).rejects.toMatchObject({ reason: "public-snapshots-disabled" })

    await expect(
      assertFileShareRenewalAllowed({ kind: "chat-html", hasFiles: true }, 7 * 86_400, {
        loadPolicy,
        getSessions: jest.fn(async () => []),
        authorizeSharedSession: jest.fn(),
      })
    ).rejects.toMatchObject({ reason: "ttl-exceeds-policy" })
    expect(loadPolicy).toHaveBeenCalledWith({ refreshOrg: true })
  })

  it("re-authorizes source shared sessions and refuses unverifiable deleted shared sessions", async () => {
    const sharedSession = { id: "shared:room-1", collaboration: binding }
    const authorizeSharedSession = jest.fn(async () => ({ orgId: "org", policyRevision: 12 }))
    const loadPolicy = jest.fn(async () => ({
      policy: DEFAULT_FILE_SHARING_POLICY,
      local: DEFAULT_FILE_SHARING_POLICY,
    }))

    await expect(
      assertFileShareRenewalAllowed(
        { kind: "chat-html", hasFiles: true, sessionIds: ["shared:room-1"] },
        7 * 86_400,
        {
          getSessions: jest.fn(async () => [sharedSession]),
          authorizeSharedSession,
          loadPolicy,
        }
      )
    ).resolves.toBeUndefined()
    expect(authorizeSharedSession).toHaveBeenCalledWith(sharedSession)
    expect(loadPolicy).toHaveBeenCalledWith({ minOrgRevision: 12 })

    await expect(
      assertFileShareRenewalAllowed(
        { kind: "file-bundle", sessionId: "shared:deleted-room" },
        3600,
        {
          getSessions: jest.fn(async () => []),
          authorizeSharedSession,
          loadPolicy,
        }
      )
    ).rejects.toMatchObject({ reason: "shared-session-unavailable" })
  })
})
