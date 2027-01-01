/** @jest-environment jsdom */
jest.mock("@/lib/db/files-library-items", () => ({
  restoreLibraryItems: jest.fn(async () => 1),
  setLibraryItemsFavorite: jest.fn(async () => 1),
  setLibraryItemsFolder: jest.fn(async () => 1),
  touchLibraryItemOpened: jest.fn(async () => undefined),
  trashLibraryItems: jest.fn(async () => 1),
}))
jest.mock("@/lib/db/files-library-folders", () => ({
  createLibraryFolder: jest.fn(async () => ({ id: "lbf_new" })),
  deleteLibraryFolder: jest.fn(async () => undefined),
  moveLibraryFolder: jest.fn(async () => undefined),
  renameLibraryFolder: jest.fn(async () => undefined),
  setLibraryFolderStyle: jest.fn(async () => undefined),
}))
jest.mock("./trash", () => ({
  purgeTrashedItems: jest.fn(async () => ({ deleted: 1, retired: 2 })),
}))
jest.mock("./duplicate", () => ({ duplicateFilesEntry: jest.fn() }))
jest.mock("./upload", () => ({ uploadFileToLibrary: jest.fn(async () => ({ key: "upload:x" })) }))
jest.mock("./workspace-files-io", () => ({
  ...jest.requireActual("./workspace-files-io"),
  hasLocalWorkspaceFiles: jest.fn(() => false),
}))
jest.mock("./use-in-chat", () => ({
  attachEntryToSession: jest.fn(async () => "draft"),
  mentionCandidateFor: jest.fn((entry: { kind: string }) =>
    entry.kind === "artifact" ? {} : null
  ),
  resolveUseInChatTarget: jest.fn(async () => ({ session: { id: "s9" }, created: false })),
  stageEntryMention: jest.fn(async () => undefined),
}))

import { restoreLibraryItems, trashLibraryItems } from "@/lib/db/files-library-items"
import { createLibraryFolder, deleteLibraryFolder } from "@/lib/db/files-library-folders"
import { useArtifactStore } from "@/stores/artifact/artifact-store"
import { duplicateFilesEntry } from "./duplicate"
import {
  capabilitiesFor,
  createLocalFilesOps,
  FILES_WORKSPACE_FILES_HELD_BACK,
  LOCAL_FILES_CAPABILITIES,
  localFilesCapabilities,
  FilesBackendError,
  heldBackOf,
  relocateHeldBack,
} from "./ops"
import { purgeTrashedItems } from "./trash"
import type { FilesEntry } from "./types"
import { attachEntryToSession, stageEntryMention } from "./use-in-chat"
import { hasLocalWorkspaceFiles } from "./workspace-files-io"

function entry(overrides: Partial<FilesEntry> = {}): FilesEntry {
  return {
    key: "artifact:a",
    kind: "artifact",
    sourceId: "a",
    title: "A",
    sourceTitle: "A",
    projectIds: [],
    sessionIds: [],
    originAlive: false,
    createdAt: 1,
    updatedAt: 1,
    ownedByFiles: false,
    hidden: false,
    sharedWithMe: false,
    creator: "user",
    searchText: "",
    ...overrides,
  }
}

const ops = createLocalFilesOps()

describe("local Files ops", () => {
  it("can do everything here, and Open leaves Files", () => {
    expect(ops.mode).toBe("local")
    expect(LOCAL_FILES_CAPABILITIES).toEqual({
      createDocuments: true,
      share: true,
      open: "navigate",
      workspaceFiles: true,
    })
  })

  it("holds workspace files back off the desktop app, saying where they are (dormancy, rule 7)", () => {
    // Not the desktop app: no ledger, no disk.
    expect(ops.capabilities).toEqual({
      ...LOCAL_FILES_CAPABILITIES,
      workspaceFiles: { reason: "no-fs-backend", remedy: "desktop" },
    })
    expect(FILES_WORKSPACE_FILES_HELD_BACK.remedy).toBe("desktop")
    ;(hasLocalWorkspaceFiles as jest.Mock).mockReturnValueOnce(true)
    expect(localFilesCapabilities()).toBe(LOCAL_FILES_CAPABILITIES)
  })

  it("write through the library's own writers", async () => {
    ;(trashLibraryItems as jest.Mock).mockResolvedValueOnce([{ trashedAt: 14 }])
    // Undo restores this very deletion: the store refuses another one by its time.
    expect(await ops.trash([entry()])).toEqual([entry({ trashedAt: 14 })])
    expect((trashLibraryItems as jest.Mock).mock.calls[0][0][0]).toMatchObject({
      kind: "artifact",
      sourceId: "a",
    })
    await ops.restore([entry()])
    expect((restoreLibraryItems as jest.Mock).mock.calls[0][0][0]).toMatchObject({
      originAlive: false,
    })
    await ops.restore([entry({ trashedAt: 14 })])
    expect(restoreLibraryItems).toHaveBeenLastCalledWith([
      expect.objectContaining({ kind: "artifact", sourceId: "a", trashedAt: 14 }),
    ])
    expect(await ops.purge([entry({ ownedByFiles: true, trashedAt: 14 })])).toEqual({ retired: 2 })
    expect((purgeTrashedItems as jest.Mock).mock.calls[0][0][0]).toMatchObject({
      ownedByFiles: true,
      trashedAt: 14,
    })
    expect(await ops.createFolder("New", "root")).toBe("lbf_new")
    expect(createLibraryFolder).toHaveBeenCalledWith({ name: "New", parentFolderId: "root" })
    const folder = { id: "lbf_1", name: "Docs" }
    expect(await ops.deleteFolder(folder, "reparent")).toBeNull()
    expect(deleteLibraryFolder).toHaveBeenCalledWith("lbf_1", "reparent")
  })

  it("names a duplicate by its new item key", async () => {
    ;(duplicateFilesEntry as jest.Mock)
      .mockResolvedValueOnce({ kind: "canvas", id: "c2" })
      .mockResolvedValueOnce({ kind: "upload", key: "upload:u2" })
    const options = { suffix: " (copy)", fallbackName: "A" }
    expect(await ops.duplicate(entry(), options)).toEqual({ kind: "canvas", key: "canvas:c2" })
    expect(await ops.duplicate(entry(), options)).toEqual({ kind: "upload", key: "upload:u2" })
  })

  it("previews the artifact the store holds, or nothing", async () => {
    useArtifactStore.setState({ artifacts: { a: { id: "a" } } } as never)
    expect(await ops.artifactFor(entry())).toEqual({ id: "a" })
    expect(await ops.artifactFor(entry({ kind: "upload" }))).toBeNull()
    useArtifactStore.setState({ artifacts: {} } as never)
    expect(await ops.artifactFor(entry())).toBeNull()
  })

  it("references documents and attaches files in this device's composer", async () => {
    expect(await ops.useInChat(entry(), "About A")).toEqual({ sessionId: "s9", how: "referenced" })
    expect(stageEntryMention).toHaveBeenCalledWith(
      expect.objectContaining({ key: "artifact:a" }),
      "s9"
    )
    const file = entry({ key: "upload:u", kind: "upload" })
    expect(await ops.useInChat(file, "x")).toEqual({ sessionId: "s9", how: "attached" })
    ;(attachEntryToSession as jest.Mock).mockResolvedValueOnce("bound")
    expect(await ops.useInChat(file, "x")).toEqual({ sessionId: "s9", how: "bound" })
  })
})

describe("held-back capabilities and backend errors (ADR-0262 S5)", () => {
  it("reads a capability as held back only when it names a reason", () => {
    const held = { reason: "team-files-viewer", remedy: "none" as const }
    expect(heldBackOf(held)).toBe(held)
    expect(heldBackOf(true)).toBeNull()
    // Absent means the library can.
    expect(heldBackOf(undefined)).toBeNull()
  })

  it("carries a Files error code and its cause", () => {
    const cause = new Error("409")
    const error = new FilesBackendError("team_files_conflict", { cause })
    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe("FilesBackendError")
    expect(error.code).toBe("team_files_conflict")
    expect(error.message).toBe("team_files_conflict")
    expect(error.cause).toBe(cause)
  })

  it("names the team mode and offers versions only where a library keeps them", () => {
    const local = createLocalFilesOps()
    expect(local.mode).toBe("local")
    expect(local.listVersions).toBeUndefined()
    expect(local.promoteVersion).toBeUndefined()
  })
})

describe("capabilitiesFor", () => {
  const held = { reason: "team-files-read-access", remedy: "none" as const }

  it("answers for the item where the library does, for everything alike where it does not", () => {
    const local = createLocalFilesOps()
    expect(capabilitiesFor(local, { entries: [entry()] })).toBe(local.capabilities)
    const each = {
      ...local,
      capabilitiesOf: () => ({ ...local.capabilities, write: held }),
    }
    expect(capabilitiesFor(each, { folderId: "f" }).write).toBe(held)
  })

  it("reads renaming and moving from write unless the library tells them apart", () => {
    expect(relocateHeldBack({})).toBeNull()
    expect(relocateHeldBack({ write: held })).toBe(held)
    expect(relocateHeldBack({ write: true, relocate: held })).toBe(held)
    expect(relocateHeldBack({ write: held, relocate: true })).toBeNull()
  })
})
