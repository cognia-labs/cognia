import { normalizeFileSpacePath } from "@/lib/filespace/paths"
import type { FileSpacePath } from "@/types/filespace"
import type { LiveGrantView } from "@/types/filespace/live"

import { resolveFilesEntryAccess } from "./access"
import type { FilesEntry } from "./types"

const p = (raw: string) => normalizeFileSpacePath(raw) as FileSpacePath

function makeEntry(overrides: Partial<FilesEntry> = {}): FilesEntry {
  return {
    key: "artifact:a1",
    kind: "artifact",
    sourceId: "a1",
    title: "Spec.md",
    sourceTitle: "Spec.md",
    originSessionId: "s1",
    projectIds: [],
    sessionIds: ["s1"],
    sharedWithMe: false,
    creator: "user",
    originAlive: true,
    createdAt: 100,
    updatedAt: 200,
    ownedByFiles: false,
    hidden: false,
    searchText: "spec.md",
    ...overrides,
  }
}

function makeGrantView(
  id: string,
  paths: LiveGrantView["grant"]["paths"],
  overrides: Partial<LiveGrantView["grant"]> = {}
): LiveGrantView {
  return {
    grant: {
      id,
      sessionId: "s1",
      label: "Team SFTP",
      createdBy: "user",
      creatorPrincipal: "owner",
      audience: { kind: "credentials" },
      protocols: ["sftp", "webdav"],
      provider: "builtin",
      permissions: ["read", "download"],
      status: "active",
      statusReason: null,
      expiresAt: 10_000,
      policyRevision: 1,
      createdAt: 500,
      updatedAt: 500,
      revokedAt: null,
      paths,
      ...overrides,
    },
    credentials: [],
  }
}

describe("resolveFilesEntryAccess", () => {
  it("matches live snapshot shares by recorded code or contentHash", async () => {
    const result = await resolveFilesEntryAccess(
      makeEntry({
        key: "session-upload:hash-1",
        kind: "session-upload",
        sourceId: "hash-1",
        contentHash: "hash-1",
      }),
      {
        now: () => 1_000,
        hasLiveGrants: () => false,
        getLibraryItem: async () => ({
          key: "session-upload:hash-1",
          kind: "session-upload",
          sourceId: "hash-1",
          sharedLinkCodes: ["code-recorded", "code-expired", "code-draft"],
          createdAt: 1,
          updatedAt: 1,
        }),
        listSharedLinks: async () => [
          {
            id: "sl_1",
            code: "code-recorded",
            kind: "file-bundle",
            title: "Bundle A",
            publicUrl: "https://share.example/share/view?c=code-recorded",
            createdAt: 900,
            expiresAt: 5_000,
            burnAfterRead: false,
            hasPassphrase: false,
            revoked: false,
          },
          {
            id: "sl_2",
            code: "code-by-hash",
            kind: "chat-html",
            title: "Chat Share",
            publicUrl: "https://share.example/share/view?c=code-by-hash",
            createdAt: 950,
            expiresAt: 6_000,
            burnAfterRead: false,
            hasPassphrase: false,
            revoked: false,
            files: [
              {
                path: "/uploads/doc.pdf",
                size: 8,
                sha256: "hash-1",
              },
            ],
          },
          {
            id: "sl_draft",
            code: "code-draft",
            kind: "file-bundle",
            publicUrl: "https://share.example/share/view?c=code-draft",
            createdAt: 100,
            burnAfterRead: false,
            hasPassphrase: false,
            revoked: false,
            publication: "publishing",
          },
          {
            id: "sl_expired",
            code: "code-expired",
            kind: "file-bundle",
            title: "Old",
            publicUrl: "https://share.example/share/view?c=code-expired",
            createdAt: 100,
            expiresAt: 999,
            burnAfterRead: false,
            hasPassphrase: false,
            revoked: false,
          },
        ],
      }
    )

    expect(result.sharedLinks).toEqual([
      {
        code: "code-by-hash",
        title: "Chat Share",
        kind: "chat-html",
        createdAt: 950,
        expiresAt: 6_000,
        url: "https://share.example/share/view?c=code-by-hash",
      },
      {
        code: "code-recorded",
        title: "Bundle A",
        kind: "file-bundle",
        createdAt: 900,
        expiresAt: 5_000,
        url: "https://share.example/share/view?c=code-recorded",
      },
    ])
    expect(result.liveGrants).toEqual([])
    expect(result.unchecked).toEqual([])
  })

  it("matches live FileSpace grants across workspace-file and Dexie mounts and ignores locked/revoked grants", async () => {
    const wsAccess = await resolveFilesEntryAccess(
      makeEntry({
        key: "workspace-file:wf1",
        kind: "workspace-file",
        sourceId: "wf1",
        workspace: {
          sessionId: "s1",
          workspaceRoot: "/repo",
          executionRoot: "/repo",
          relPath: "src/lib/index.ts",
        },
      }),
      {
        now: () => 1_000,
        hasLiveGrants: () => true,
        getLibraryItem: async () => undefined,
        listSharedLinks: async () => [],
        loadFileSpace: async () => ({
          sessionId: "s1",
          status: "available",
          hostId: "local",
          mounts: [
            {
              id: "workspace",
              virtualPath: "/workspace",
              backing: "disk",
              label: "repo",
              hostPath: "/repo",
              managed: false,
              writable: true,
              status: "available",
            },
          ],
        }),
        listDexieEntries: async () => ({ uploads: [], artifacts: [] }),
        listLiveGrants: async () => [
          makeGrantView("g-match", [
            {
              mountId: "workspace",
              relPath: "src",
              isDir: true,
              mountFingerprint: "fp",
              virtualPath: "/workspace/src",
            },
          ]),
          makeGrantView("g-miss", [
            {
              mountId: "workspace",
              relPath: "docs",
              isDir: true,
              mountFingerprint: "fp",
              virtualPath: "/workspace/docs",
            },
          ]),
          makeGrantView(
            "g-revoked",
            [
              {
                mountId: "workspace",
                relPath: "",
                isDir: true,
                mountFingerprint: "fp",
                virtualPath: "/workspace",
              },
            ],
            { status: "revoked" }
          ),
        ],
      }
    )

    expect(wsAccess.liveGrants).toEqual([
      {
        id: "g-match",
        sessionId: "s1",
        label: "Team SFTP",
        audienceKind: "credentials",
        protocols: ["sftp", "webdav"],
        permissions: ["read", "download"],
        status: "active",
        expiresAt: 10_000,
        matchedPaths: ["/workspace/src"],
      },
    ])

    const artifactAccess = await resolveFilesEntryAccess(makeEntry(), {
      now: () => 1_000,
      hasLiveGrants: () => true,
      getLibraryItem: async () => undefined,
      listSharedLinks: async () => [],
      loadFileSpace: async () => ({
        sessionId: "s1",
        status: "available",
        hostId: "local",
        mounts: [],
      }),
      listDexieEntries: async () => ({
        uploads: [],
        artifacts: [
          {
            mountId: "artifacts",
            path: p("/artifacts/Spec.md"),
            name: "Spec.md",
            size: 12,
            mediaType: "text/markdown",
            createdAt: 1,
            updatedAt: 2,
            sourceId: "a1",
            sourceAvailable: true,
          },
        ],
      }),
      listLiveGrants: async () => [
        makeGrantView("g-art", [
          {
            mountId: "artifacts",
            relPath: "Spec.md",
            isDir: false,
            mountFingerprint: "fp",
            virtualPath: "/artifacts/Spec.md",
          },
        ]),
      ],
    })
    expect(artifactAccess.liveGrants.map((g) => g.id)).toEqual(["g-art"])
  })

  describe("a source that cannot be read is reported, not taken as empty (F01)", () => {
    const uploads = {
      mountId: "uploads",
      relPath: "a.txt",
      isDir: false,
      mountFingerprint: "fp",
      virtualPath: "/uploads/a.txt",
    }
    const link = {
      id: "sl_1",
      code: "found",
      kind: "file-bundle" as const,
      publicUrl: "https://share.example/share/view?c=found",
      createdAt: 1,
      burnAfterRead: false,
      hasPassphrase: false,
      revoked: false,
      files: [{ path: "/a.txt", size: 1, sha256: "h" }],
    }
    const upload = makeEntry({ key: "upload:u1", kind: "upload", sourceId: "u1", contentHash: "h" })
    const working = {
      now: () => 1_000,
      hasLiveGrants: () => true,
      getLibraryItem: async () => undefined,
      listSharedLinks: async () => [],
      listLiveGrants: async () => [],
      loadFileSpace: async () => {
        throw new Error("not needed")
      },
      listDexieEntries: async () => ({ uploads: [], artifacts: [] }),
    }
    const fail = async () => {
      throw new Error("unavailable")
    }

    it("confirms nothing is shared when every source answered", async () => {
      expect(await resolveFilesEntryAccess(upload, working)).toEqual({
        sharedLinks: [],
        liveGrants: [],
        unchecked: [],
      })
    })

    it("names the share links when they or the item cannot be read", async () => {
      expect(
        (await resolveFilesEntryAccess(upload, { ...working, listSharedLinks: fail })).unchecked
      ).toEqual(["share-links"])
      const withoutItem = await resolveFilesEntryAccess(upload, {
        ...working,
        getLibraryItem: fail,
        listSharedLinks: async () => [link],
      })
      // A link matched by content is still shown.
      expect(withoutItem.sharedLinks.map((l) => l.code)).toEqual(["found"])
      expect(withoutItem.unchecked).toEqual(["share-links"])
    })

    it("names live grants when one conversation cannot be asked, keeping the others", async () => {
      const result = await resolveFilesEntryAccess(
        { ...upload, originSessionId: "s1", sessionIds: ["s1", "s2"] },
        {
          ...working,
          listLiveGrants: async ({ sessionId }) => {
            if (sessionId === "s1") throw new Error("host busy")
            return [makeGrantView("g2", [{ ...uploads, relPath: "" }], { sessionId: "s2" })]
          },
        }
      )
      expect(result.liveGrants.map((g) => g.id)).toEqual(["g2"])
      expect(result.unchecked).toEqual(["live-grants"])
    })

    it("names live grants when a grant cannot be matched to the file", async () => {
      const listLiveGrants = async () => [makeGrantView("g", [uploads])]
      expect(
        await resolveFilesEntryAccess(upload, {
          ...working,
          listLiveGrants,
          listDexieEntries: fail,
        })
      ).toMatchObject({ liveGrants: [], unchecked: ["live-grants"] })
      expect(
        await resolveFilesEntryAccess(
          makeEntry({
            key: "workspace-file:w",
            kind: "workspace-file",
            workspace: {
              sessionId: "s1",
              workspaceRoot: "/repo",
              executionRoot: "/repo",
              relPath: "a.txt",
            },
          }),
          { ...working, listLiveGrants, loadFileSpace: fail }
        )
      ).toMatchObject({ liveGrants: [], unchecked: ["live-grants"] })
    })
  })
})
