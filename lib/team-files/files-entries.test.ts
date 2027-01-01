import { FilesBackendError } from "@/lib/files-library/ops"
import { teamFolderId } from "@/lib/files-library/team-section"
import type { FilesAccess, FilesEntry } from "@/lib/files-library/types"
import type { TeamFileEntry, TeamFileVersionWithPins } from "@/types/team-files"

import { TeamFilesError } from "./errors"
import {
  inFilesTerms,
  sortVersionsNewestFirst,
  TEAM_FILES_HELD_BACK,
  teamFileToFilesEntry,
  teamFilesDenied,
  teamFilesErrorCode,
  teamFolderChain,
  teamFolderRow,
  teamVersionToFilesVersion,
  teamChangeCapabilities,
  teamTargetCapabilities,
  teamWriteHeldBack,
  type TeamPlaceAccess,
} from "./files-entries"

const ME = "usr_me"

function entry(
  overrides: Partial<TeamFileVersionWithPins> = {},
  path = "Docs/plan.pdf"
): TeamFileEntry {
  return {
    id: "tfe_1",
    workspaceId: "ws_a",
    path,
    name: path.split("/").at(-1)!,
    revision: 3,
    trashedAt: null,
    trashedByUserId: null,
    createdByUserId: ME,
    updatedByUserId: ME,
    createdAt: 100,
    updatedAt: 200,
    currentVersion: {
      id: "tfv_9",
      entryId: "tfe_1",
      entryRevision: 3,
      byteLength: 42,
      sha256: "ab".repeat(32),
      mediaType: "application/pdf",
      uploadedByUserId: ME,
      uploadMethod: "person",
      createdAt: 200,
      ...overrides,
    },
  }
}

describe("teamFileToFilesEntry", () => {
  it("draws a team file as an upload card in its parent's team folder", () => {
    const card = teamFileToFilesEntry(entry(), { userId: ME })
    expect(card).toMatchObject({
      key: "team:ws_a:tfe_1",
      kind: "upload",
      sourceId: "tfe_1",
      title: "plan.pdf",
      mediaType: "application/pdf",
      byteSize: 42,
      sharedWithMe: false,
      creator: "user",
      folderId: teamFolderId("ws_a", "Docs"),
      ownedByFiles: false,
      contentHash: "ab".repeat(32),
      team: {
        workspaceId: "ws_a",
        entryId: "tfe_1",
        path: "Docs/plan.pdf",
        revision: 3,
        version: {
          id: "tfv_9",
          byteLength: 42,
          sha256: "ab".repeat(32),
          mediaType: "application/pdf",
        },
      },
    })
    expect(card.trashedAt).toBeUndefined()
  })

  it("puts a file at the root in the workspace root folder", () => {
    expect(teamFileToFilesEntry(entry({}, "a.txt"), { userId: ME }).folderId).toBe(
      teamFolderId("ws_a", "")
    )
  })

  it("reads shared and AI the way the server's views do", () => {
    // others: a person other than me.
    expect(
      teamFileToFilesEntry(entry({ uploadedByUserId: "usr_bo" }), { userId: ME })
    ).toMatchObject({
      sharedWithMe: true,
      creator: "user",
    })
    // A person no longer known still counts as someone else.
    expect(
      teamFileToFilesEntry(entry({ uploadedByUserId: null }), { userId: ME }).sharedWithMe
    ).toBe(true)
    // agent: never "shared", whoever ran it.
    expect(
      teamFileToFilesEntry(entry({ uploadMethod: "agent", uploadedByUserId: "usr_bo" }), {
        userId: ME,
      })
    ).toMatchObject({ sharedWithMe: false, creator: "ai" })
  })

  it("carries the Trash time of a trashed file", () => {
    const trashed = { ...entry(), trashedAt: 500 }
    expect(teamFileToFilesEntry(trashed, { userId: ME }).trashedAt).toBe(500)
  })
})

describe("team folder rows", () => {
  it("names the root after the workspace and chains every folder down to the path", () => {
    const chain = teamFolderChain("ws_a", "Design", "a/b", 7)
    expect(chain.map((folder) => [folder.id, folder.name, folder.parentFolderId])).toEqual([
      [teamFolderId("ws_a", ""), "Design", ""],
      [teamFolderId("ws_a", "a"), "a", teamFolderId("ws_a", "")],
      [teamFolderId("ws_a", "a/b"), "b", teamFolderId("ws_a", "a")],
    ])
    expect(teamFolderChain("ws_a", "Design", "", 7)).toHaveLength(1)
  })

  it("gives a row its parent's id", () => {
    expect(teamFolderRow("ws_a", "x/y", "y", 1).parentFolderId).toBe(teamFolderId("ws_a", "x"))
  })
})

describe("versions", () => {
  const version = (id: string, createdAt: number, extra: Partial<TeamFileVersionWithPins> = {}) =>
    ({
      ...entry().currentVersion,
      id,
      createdAt,
      current: false,
      pins: [],
      ...extra,
    }) as TeamFileVersionWithPins

  it("maps a version with its pins, promotion and current flag", () => {
    expect(
      teamVersionToFilesVersion(
        version("tfv_2", 5, {
          current: true,
          promotedFromVersionId: "tfv_1",
          pins: [{ holderId: "a" }, { holderId: "b" }] as TeamFileVersionWithPins["pins"],
        })
      )
    ).toEqual({
      id: "tfv_2",
      byteLength: 42,
      sha256: "ab".repeat(32),
      mediaType: "application/pdf",
      createdAt: 5,
      uploadedBy: ME,
      method: "person",
      promotedFrom: "tfv_1",
      current: true,
      pinnedBy: 2,
    })
    expect(teamVersionToFilesVersion(version("tfv_1", 1)).promotedFrom).toBeUndefined()
  })

  it("sorts newest first, by id on a tie", () => {
    const sorted = sortVersionsNewestFirst(
      [version("tfv_1", 1), version("tfv_3", 3), version("tfv_2a", 2), version("tfv_2b", 2)].map(
        teamVersionToFilesVersion
      )
    )
    expect(sorted.map((v) => v.id)).toEqual(["tfv_3", "tfv_2b", "tfv_2a", "tfv_1"])
  })
})

describe("teamFilesErrorCode", () => {
  const failure = (kind: TeamFilesError["kind"], reason?: string) =>
    new TeamFilesError("x", { status: 409, kind, ...(reason ? { reason } : {}) })

  it("words each server refusal", () => {
    expect(teamFilesErrorCode(failure("forbidden"))).toBe("team_files_forbidden")
    expect(teamFilesErrorCode(failure("quota"))).toBe("team_files_quota")
    expect(teamFilesErrorCode(failure("range"))).toBe("team_files_unavailable")
    expect(teamFilesErrorCode(failure("conflict"))).toBe("team_files_conflict")
    expect(teamFilesErrorCode(failure("conflict", "version_mismatch"))).toBe("team_files_conflict")
  })

  it("gives conflicts with their own wording their code", () => {
    expect(teamFilesErrorCode(failure("conflict", "exists"))).toBe("team_files_path_taken")
    expect(teamFilesErrorCode(failure("conflict", "path_occupied"))).toBe("team_files_path_taken")
    expect(teamFilesErrorCode(failure("conflict", "folder_clash"))).toBe("team_files_folder_clash")
    expect(teamFilesErrorCode(failure("conflict", "into_itself"))).toBe("team_files_into_itself")
    expect(teamFilesErrorCode(failure("conflict", "pinned"))).toBe("team_files_pinned")
    expect(teamFilesErrorCode(failure("conflict", "workspace_archived"))).toBe(
      "team_files_workspace_archived"
    )
    expect(teamFilesErrorCode(failure("conflict", "workspace_retired"))).toBe(
      "team_files_workspace_retired"
    )
    expect(teamFilesErrorCode(failure("conflict", "access_request_exists"))).toBe(
      "team_files_access_request_exists"
    )
    expect(teamFilesErrorCode(failure("forbidden", "restricted_folder"))).toBe(
      "team_files_restricted_folder"
    )
  })

  it("keeps a Files code and reads anything else as unavailable", () => {
    expect(teamFilesErrorCode(new FilesBackendError("team_files_bad_name"))).toBe(
      "team_files_bad_name"
    )
    expect(teamFilesErrorCode(new TypeError("network"))).toBe("team_files_unavailable")
  })

  it("tells a refusal to show something from a try that failed", () => {
    expect(teamFilesDenied(teamFilesErrorCode(failure("forbidden")))).toBe(true)
    expect(teamFilesDenied(teamFilesErrorCode(failure("forbidden", "restricted_folder")))).toBe(
      true
    )
    expect(teamFilesDenied(teamFilesErrorCode(failure("conflict")))).toBe(false)
    expect(teamFilesDenied(teamFilesErrorCode(new TypeError("network")))).toBe(false)
  })
})

describe("inFilesTerms", () => {
  it("passes a result through", async () => {
    await expect(inFilesTerms(async () => 7)).resolves.toBe(7)
  })

  it("turns a failure into a worded Files error that keeps the cause", async () => {
    const cause = new TeamFilesError("x", { status: 403, kind: "forbidden" })
    const error = await inFilesTerms(async () => {
      throw cause
    }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(FilesBackendError)
    expect((error as FilesBackendError).code).toBe("team_files_forbidden")
    expect((error as FilesBackendError).cause).toBe(cause)
  })

  it("lets a cancel through as itself", async () => {
    const abort = new DOMException("stop", "AbortError")
    await expect(
      inFilesTerms(async () => {
        throw abort
      })
    ).rejects.toBe(abort)
  })
})

describe("teamWriteHeldBack", () => {
  it("holds changes back on a phone, in a read-only rollout and for a Viewer", () => {
    expect(
      teamWriteHeldBack({
        phone: true,
        role: "maintainer",
        featureState: "available",
        archived: false,
      })
    ).toBe(TEAM_FILES_HELD_BACK.phone)
    expect(
      teamWriteHeldBack({
        phone: false,
        role: "member",
        featureState: "read-only",
        archived: false,
      })
    ).toBe(TEAM_FILES_HELD_BACK.readOnly)
    expect(
      teamWriteHeldBack({ phone: false, role: "member", featureState: "off", archived: false })
    ).toBe(TEAM_FILES_HELD_BACK.readOnly)
    expect(
      teamWriteHeldBack({
        phone: false,
        role: "viewer",
        featureState: "available",
        archived: false,
      })
    ).toBe(TEAM_FILES_HELD_BACK.viewer)
  })

  it("lets members and maintainers change files, and an unknown role try (the server decides)", () => {
    expect(
      teamWriteHeldBack({
        phone: false,
        role: "member",
        featureState: "available",
        archived: false,
      })
    ).toBeNull()
    expect(
      teamWriteHeldBack({
        phone: false,
        role: "maintainer",
        featureState: "existing-only",
        archived: false,
      })
    ).toBeNull()
    expect(
      teamWriteHeldBack({ phone: false, role: null, featureState: null, archived: false })
    ).toBeNull()
  })

  it("labels every held-back reason with a desktop remedy only for the phone (rule 7)", () => {
    for (const [key, held] of Object.entries(TEAM_FILES_HELD_BACK)) {
      expect(held.reason.startsWith("team-files-")).toBe(true)
      expect(held.remedy).toBe(key === "phone" ? "desktop" : "none")
    }
  })
})

describe("what the server says somebody has access to (F04)", () => {
  const standing = (role: "viewer" | "member" | "maintainer" | null) => ({
    phone: false,
    role,
    featureState: "available" as const,
    archived: false,
  })

  it("goes by the access, not the role, once it is known", () => {
    // Given write on one item: a Viewer may change it.
    expect(teamChangeCapabilities(standing("viewer"), "write").write).toBe(true)
    // In a restricted folder with a read grant: a member may not.
    expect(teamChangeCapabilities(standing("member"), "read")).toEqual({
      write: TEAM_FILES_HELD_BACK.readAccess,
      createFiles: TEAM_FILES_HELD_BACK.readAccess,
      deleteForever: TEAM_FILES_HELD_BACK.readAccess,
    })
    expect(teamChangeCapabilities(standing("viewer"), "read").write).toBe(
      TEAM_FILES_HELD_BACK.viewer
    )
    expect(teamChangeCapabilities(standing("member"), "write").deleteForever).toBe(
      TEAM_FILES_HELD_BACK.maintainer
    )
    expect(teamChangeCapabilities(standing(null), "manage").deleteForever).toBe(true)
  })

  const entryAt = (path: string, access: FilesAccess | undefined, workspaceId = "ws_1") =>
    ({
      key: path,
      team: { workspaceId, entryId: path, path, revision: 1, access },
    }) as unknown as FilesEntry
  const place = (folders: Record<string, FilesAccess> = {}): TeamPlaceAccess => ({
    capabilities: { createDocuments: true, share: true, open: "preview", workspaceFiles: true },
    workspaceId: "ws_1",
    standingIn: () => standing("member"),
    folderAccess: (_workspaceId, path) => folders[path],
  })

  it("lets an item change where it stays when its folder takes no changes", () => {
    const caps = teamTargetCapabilities(place({ Finance: "read" }), {
      entries: [entryAt("Finance/plan.md", "write")],
    })
    expect(caps).toMatchObject({ write: true, relocate: TEAM_FILES_HELD_BACK.folderAccess })
    expect(
      teamTargetCapabilities(place({ Finance: "write" }), {
        entries: [entryAt("Finance/plan.md", "write")],
      }).relocate
    ).toBe(true)
  })

  it("offers a selection what any of it takes, one item at a time", () => {
    const own = place({ "": "read" })
    const readOnly = entryAt("a.md", "read")
    const fixed = entryAt("b.md", "write")
    expect(teamTargetCapabilities(own, { entries: [readOnly, fixed] })).toMatchObject({
      write: true,
      // Neither can be moved, though one may change and the other has another reason.
      relocate: TEAM_FILES_HELD_BACK.readAccess,
    })
    expect(teamTargetCapabilities(own, { entries: [] })).toBe(own.capabilities)
  })

  it("leaves filing to the item's own workspace, and its folders to it entirely", () => {
    const caps = teamTargetCapabilities(place(), {
      entries: [entryAt("x.md", "write", "ws_2")],
    })
    expect(caps).toMatchObject({ write: true, relocate: TEAM_FILES_HELD_BACK.otherWorkspace })
    expect(teamTargetCapabilities(place(), { folderId: teamFolderId("ws_2", "Docs") }).write).toBe(
      TEAM_FILES_HELD_BACK.otherWorkspace
    )
  })

  it("judges a folder by itself and the folder above it", () => {
    const folders = place({ Finance: "read", "Finance/Q4": "write", Open: "write", "": "write" })
    expect(teamTargetCapabilities(folders, { folderId: teamFolderId("ws_1", "Finance") })).toEqual(
      expect.objectContaining({
        write: TEAM_FILES_HELD_BACK.readAccess,
        createFiles: TEAM_FILES_HELD_BACK.readAccess,
        relocate: TEAM_FILES_HELD_BACK.readAccess,
      })
    )
    expect(
      teamTargetCapabilities(folders, { folderId: teamFolderId("ws_1", "Finance/Q4") })
    ).toMatchObject({ write: true, relocate: TEAM_FILES_HELD_BACK.folderAccess })
    expect(
      teamTargetCapabilities(folders, { folderId: teamFolderId("ws_1", "Open") }).relocate
    ).toBe(true)
  })

  it("judges a trashed folder by its own access", () => {
    const trashedFolder = {
      id: "f",
      name: "Old",
      path: "Old",
      trashedAt: 1,
      revision: 1,
      access: "read" as const,
    }
    expect(teamTargetCapabilities(place(), { trashedFolder })).toMatchObject({
      write: TEAM_FILES_HELD_BACK.readAccess,
      deleteForever: TEAM_FILES_HELD_BACK.readAccess,
    })
  })
})
