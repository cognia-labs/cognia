import {
  FilesBackendError,
  type FilesCapabilities,
  type FilesFolderRef,
  type FilesTrashedFolder,
} from "@/lib/files-library/ops"
import { teamFolderId } from "@/lib/files-library/team-section"
import type { FilesEntry } from "@/lib/files-library/types"

import { TeamFilesClient } from "./client"
import { TEAM_FILES_HELD_BACK, teamFileToFilesEntry } from "./files-entries"
import { createTeamFilesOps } from "./files-ops"
import { FakeTeamFilesServer } from "./testing/fake-team-files-server"

const ORG = "org_acme00000000000000000"
const WS = "ws_design"

const bytesOf = (text: string) => new TextEncoder().encode(text)

const CAPABILITIES: FilesCapabilities = {
  createDocuments: TEAM_FILES_HELD_BACK.createDocuments,
  share: TEAM_FILES_HELD_BACK.share,
  open: "preview",
  workspaceFiles: TEAM_FILES_HELD_BACK.organize,
  organize: TEAM_FILES_HELD_BACK.organize,
  duplicate: TEAM_FILES_HELD_BACK.duplicate,
  useInChat: true,
}

function setup(capabilities: Partial<FilesCapabilities> = {}, withClient = true) {
  const server = new FakeTeamFilesServer({
    orgId: ORG,
    workspaces: [{ id: WS, name: "Design", role: "maintainer" }],
  })
  const client = new TeamFilesClient({ transport: server.personTransport(), orgId: ORG })
  const onChanged = jest.fn()
  const resolveChatTarget = jest.fn(async (_title: string) => ({ session: { id: "chat_1" } }))
  const stageInChat = jest.fn((_sessionId: string, _inputs: unknown[]) => 0)
  const ops = createTeamFilesOps({
    client: withClient ? client : null,
    workspaceId: WS,
    workspaceName: "Design",
    capabilities: { ...CAPABILITIES, ...capabilities },
    onChanged,
    resolveChatTarget,
    stageInChat,
  })
  const card = (path: string) =>
    teamFileToFilesEntry(server.live(WS, path)!, { userId: server.userId })
  /** The folder at `path` as a listing shows it now. */
  const seen = (path: string): FilesFolderRef => {
    const folder = server.liveFolder(WS, path)!
    return {
      id: teamFolderId(WS, folder.path),
      name: folder.name,
      seen: {
        serverId: folder.id,
        path: folder.path,
        revision: folder.revision,
        listedSeq: server.currentSeq(WS),
        restricted: folder.restricted,
        canAccess: true,
      },
    }
  }
  return { server, client, onChanged, ops, card, seen, resolveChatTarget, stageInChat }
}

const codeOf = async (promise: Promise<unknown>) => {
  const error = await promise.catch((caught: unknown) => caught)
  expect(error).toBeInstanceOf(FilesBackendError)
  return (error as FilesBackendError).code
}

describe("createTeamFilesOps", () => {
  it("is the team mode with the capabilities it was given", () => {
    const { ops } = setup()
    expect(ops.mode).toBe("team")
    expect(ops.capabilities.open).toBe("preview")
  })

  describe("upload", () => {
    it("puts a new file in the folder, reporting progress", async () => {
      const { server, ops, onChanged } = setup()
      const folderId = teamFolderId(WS, "New")
      const progress: number[] = []
      await ops.upload(new File(["hello"], "a.txt", { type: "text/plain" }), {
        folderId,
        onProgress: ({ uploadedBytes }) => progress.push(uploadedBytes),
      })
      expect(new TextDecoder().decode(server.read(WS, "New/a.txt")!)).toBe("hello")
      expect(progress[0]).toBe(0)
      expect(progress.at(-1)).toBe(5)
      expect(onChanged).toHaveBeenCalled()
    })

    it("builds a new version on what is there", async () => {
      const { server, ops } = setup()
      const first = server.seed(WS, "a.txt", bytesOf("one"))
      await ops.upload(new File(["two"], "a.txt"), { folderId: teamFolderId(WS, "") })
      const live = server.live(WS, "a.txt")!
      expect(live.id).toBe(first.id)
      expect(live.currentVersion.id).not.toBe(first.currentVersion.id)
      expect(new TextDecoder().decode(server.read(WS, "a.txt")!)).toBe("two")
    })

    it("refuses a folder of another workspace and a name that is not one segment", async () => {
      const { ops } = setup()
      expect(
        await codeOf(
          ops.upload(new File(["x"], "a.txt"), { folderId: teamFolderId("ws_other", "") })
        )
      ).toBe("team_files_other_workspace")
      expect(
        await codeOf(ops.upload(new File(["x"], "a\\b.txt"), { folderId: teamFolderId(WS, "") }))
      ).toBe("team_files_bad_name")
    })

    it("is refused where changes are held back, before any request", async () => {
      const { ops, server } = setup({ write: TEAM_FILES_HELD_BACK.viewer })
      expect(await codeOf(ops.upload(new File(["x"], "a.txt"), {}))).toBe("team_files_held_back")
      expect(server.requests).toEqual([])
    })
  })

  it("refuses every call while there is no session", async () => {
    const { ops } = setup({}, false)
    expect(await codeOf(ops.upload(new File(["x"], "a.txt"), {}))).toBe("team_files_signed_out")
  })

  describe("rename, move and trash", () => {
    it("renames in place, naming the revision it read", async () => {
      const { server, ops, card, onChanged } = setup()
      server.seed(WS, "Docs/a.txt", bytesOf("a"))
      await ops.rename(card("Docs/a.txt"), "b.txt")
      expect(server.live(WS, "Docs/b.txt")).not.toBeNull()
      expect(server.live(WS, "Docs/a.txt")).toBeNull()
      expect(onChanged).toHaveBeenCalledTimes(1)
    })

    it("reports a change made elsewhere as a conflict instead of overwriting it", async () => {
      const { server, ops, card } = setup()
      server.seed(WS, "a.txt", bytesOf("a"))
      const stale = card("a.txt")
      server.seed(WS, "a.txt", bytesOf("changed"))
      expect(await codeOf(ops.rename(stale, "b.txt"))).toBe("team_files_conflict")
    })

    it("words a taken path", async () => {
      const { server, ops, card } = setup()
      server.seed(WS, "a.txt", bytesOf("a"))
      server.seed(WS, "b.txt", bytesOf("b"))
      expect(await codeOf(ops.rename(card("a.txt"), "B.txt"))).toBe("team_files_path_taken")
    })

    it("moves files into a folder under their own names", async () => {
      const { server, ops, card } = setup()
      server.seed(WS, "a.txt", bytesOf("a"))
      server.seed(WS, "b.txt", bytesOf("b"))
      await ops.moveToFolder([card("a.txt"), card("b.txt")], teamFolderId(WS, "Archive"))
      expect(server.live(WS, "Archive/a.txt")).not.toBeNull()
      expect(server.live(WS, "Archive/b.txt")).not.toBeNull()
    })

    it("trashes, restores and purges", async () => {
      const { server, client, ops, card } = setup()
      const seeded = server.seed(WS, "a.txt", bytesOf("a"))
      const [trashed] = (await ops.trash([card("a.txt")])) as [FilesEntry]
      expect(server.live(WS, "a.txt")).toBeNull()
      // What Undo gets is the entry as the Trash holds it, down to the revision.
      const inTrash = teamFileToFilesEntry(await client.entry(WS, seeded.id), {
        userId: server.userId,
      })
      expect(trashed).toMatchObject({
        trashedAt: inTrash.trashedAt,
        team: { entryId: seeded.id, revision: inTrash.team!.revision },
      })
      await ops.restore([trashed])
      expect(server.live(WS, "a.txt")).not.toBeNull()
      // A04: purging a restored live file (or with a stale revision) is refused.
      expect(await codeOf(ops.purge([trashed]))).toBe("team_files_not_trashed")
      await ops.trash([card("a.txt")])
      const trashedAgain = teamFileToFilesEntry(await client.entry(WS, seeded.id), {
        userId: server.userId,
      })
      await expect(ops.purge([trashedAgain])).resolves.toEqual({ retired: 0 })
      expect(server.entries.has(seeded.id)).toBe(false)
    })

    it("does not undo a deletion that somebody has undone and made again (F05)", async () => {
      const { server, ops, card } = setup()
      server.seed(WS, "a.txt", bytesOf("a"))
      server.seed(WS, "b.txt", bytesOf("b"))
      const undo = await ops.trash([card("a.txt"), card("b.txt")])
      const a = undo.find((entry) => entry.title === "a.txt")!
      // A teammate restores it, changes it and deletes it on purpose.
      await ops.restore([a])
      server.seed(WS, "a.txt", bytesOf("theirs"))
      await ops.trash([card("a.txt")])
      const error = await ops.restore(undo).catch((caught: unknown) => caught)
      expect(error).toMatchObject({
        code: "team_files_changed_since_trashed",
        succeeded: [expect.objectContaining({ title: "b.txt" })],
      })
      expect(server.live(WS, "a.txt")).toBeNull()
      expect(server.live(WS, "b.txt")).not.toBeNull()
    })

    it("holds purge back for anyone but a Maintainer", async () => {
      const { server, ops, card } = setup({ deleteForever: TEAM_FILES_HELD_BACK.maintainer })
      server.seed(WS, "a.txt", bytesOf("a"))
      expect(await codeOf(ops.purge([card("a.txt")]))).toBe("team_files_held_back")
    })

    it("refuses an item that is not a team file", async () => {
      const { ops, server, card } = setup()
      server.seed(WS, "a.txt", bytesOf("a"))
      const { team: _team, ...local } = card("a.txt")
      expect(await codeOf(ops.rename(local, "b.txt"))).toBe("team_files_not_team")
    })
  })

  it("changes a match from another workspace there, and files nothing across the two (F04)", async () => {
    const server = new FakeTeamFilesServer({
      orgId: ORG,
      workspaces: [
        { id: WS, name: "Design" },
        { id: "ws_other", name: "Other" },
      ],
    })
    const client = new TeamFilesClient({ transport: server.personTransport(), orgId: ORG })
    const other = server.seed("ws_other", "a.txt", bytesOf("a"))
    const mine = server.seed(WS, "b.txt", bytesOf("b"))
    const ops = createTeamFilesOps({
      client,
      workspaceId: WS,
      workspaceName: "Design",
      capabilities: CAPABILITIES,
      onChanged: jest.fn(),
    })
    const [there, here] = [other, mine].map((entry) =>
      teamFileToFilesEntry(entry, { userId: server.userId })
    ) as [FilesEntry, FilesEntry]

    const moved = await ops
      .moveToFolder([here, there], teamFolderId(WS, "Docs"))
      .catch((error: unknown) => error)
    expect(moved).toMatchObject({
      code: "team_files_other_workspace",
      succeeded: [here],
      failed: [expect.objectContaining({ entry: there })],
    })
    expect(server.live("ws_other", "a.txt")).not.toBeNull()

    const trashed = await ops.trash([there])
    expect(server.live("ws_other", "a.txt")).toBeNull()
    await ops.restore(trashed)
    expect(server.live("ws_other", "a.txt")).not.toBeNull()
  })

  it("refuses the items that do not take a change and makes it to the rest (F04)", async () => {
    const { server, client, onChanged, card } = setup()
    server.seed(WS, "read.txt", bytesOf("r"))
    server.seed(WS, "write.txt", bytesOf("w"))
    const readAccess = TEAM_FILES_HELD_BACK.readAccess
    const ops = createTeamFilesOps({
      client,
      workspaceId: WS,
      workspaceName: "Design",
      capabilities: CAPABILITIES,
      capabilitiesOf: (target) => ({
        ...CAPABILITIES,
        ...("folderId" in target && target.folderId === teamFolderId(WS, "Locked")
          ? { write: readAccess }
          : "entries" in target && target.entries.some((entry) => entry.title === "read.txt")
            ? { write: readAccess, relocate: readAccess, deleteForever: readAccess }
            : {}),
      }),
      onChanged,
    })
    await expect(ops.trash([card("read.txt"), card("write.txt")])).rejects.toMatchObject({
      code: "team_files_held_back",
      succeeded: [expect.objectContaining({ title: "write.txt" })],
    })
    expect(server.live(WS, "read.txt")).not.toBeNull()
    expect(server.live(WS, "write.txt")).toBeNull()

    const before = server.requests.length
    const locked = teamFolderId(WS, "Locked")
    expect(await codeOf(ops.rename(card("read.txt"), "x.txt"))).toBe("team_files_held_back")
    expect(await codeOf(ops.moveToFolder([card("read.txt")], locked))).toBe("team_files_held_back")
    expect(await codeOf(ops.createFolder("New", locked))).toBe("team_files_held_back")
    expect(await codeOf(ops.deleteFolder({ id: locked, name: "Locked" }, "cascade"))).toBe(
      "team_files_held_back"
    )
    expect(await codeOf(ops.upload(new File(["x"], "x"), { folderId: locked }))).toBe(
      "team_files_held_back"
    )
    expect(server.requests).toHaveLength(before)
  })

  it("holds back what the first version does not offer (rule 7)", async () => {
    const { ops, server, card } = setup()
    server.seed(WS, "a.txt", bytesOf("a"))
    const entry = card("a.txt")
    for (const call of [
      ops.setFavorite([entry], true),
      ops.setTags([entry], ["x"]),
      ops.saveCollection({ name: "x", query: {} as never }),
      ops.deleteCollection("c"),
      ops.setFolderStyle(teamFolderId(WS, "a"), { color: null }),
      ops.duplicate(entry, {} as never),
    ]) {
      expect(await codeOf(call)).toBe("team_files_held_back")
    }
    await expect(ops.artifactFor(entry)).resolves.toBeNull()
    await expect(ops.touch(entry)).resolves.toBeUndefined()
  })

  describe("use in chat (S6)", () => {
    it("stages the file's current version for the conversation's next message", async () => {
      const { ops, server, card, resolveChatTarget, stageInChat } = setup()
      const seeded = server.seed(WS, "Docs/data.csv", bytesOf("rows"), "text/csv")
      await expect(ops.useInChat(card("Docs/data.csv"), "New chat")).resolves.toEqual({
        sessionId: "chat_1",
        how: "attached",
      })
      expect(resolveChatTarget).toHaveBeenCalledWith("New chat")
      expect(stageInChat).toHaveBeenCalledWith("chat_1", [
        {
          workspaceId: WS,
          workspaceName: "Design",
          entryId: seeded.id,
          versionId: seeded.currentVersion.id,
          path: "Docs/data.csv",
          byteLength: 4,
          sha256: seeded.currentVersion.sha256,
          mediaType: "text/csv",
        },
      ])
    })

    it("says so when the message is full, and refuses a held-back place", async () => {
      const full = setup()
      full.stageInChat.mockReturnValue(1)
      full.server.seed(WS, "a.txt", bytesOf("a"))
      expect(await codeOf(full.ops.useInChat(full.card("a.txt"), "t"))).toBe(
        "team_files_inputs_full"
      )
      const held = setup({ useInChat: TEAM_FILES_HELD_BACK.phone })
      held.server.seed(WS, "a.txt", bytesOf("a"))
      expect(await codeOf(held.ops.useInChat(held.card("a.txt"), "t"))).toBe("team_files_held_back")
      expect(held.stageInChat).not.toHaveBeenCalled()
    })
  })

  describe("folders", () => {
    it("creates persistent folders on the server and supports rename, move, trash, restore and purge (F09)", async () => {
      const { ops, server, seen } = setup()
      const id = await ops.createFolder("Plans", teamFolderId(WS, ""))
      expect(id).toBe(teamFolderId(WS, "Plans"))
      expect(server.liveFolder(WS, "Plans")).not.toBeNull()

      await ops.renameFolder(seen("Plans"), "Roadmap")
      expect(server.liveFolder(WS, "Roadmap")).not.toBeNull()
      await ops.moveFolder(seen("Roadmap"), teamFolderId(WS, "Q1"))
      expect(server.liveFolder(WS, "Q1/Roadmap")).not.toBeNull()
      server.seed(WS, "Q1/Roadmap/a.txt", bytesOf("hello"))

      const serverId = server.liveFolder(WS, "Q1/Roadmap")!.id
      const undo = (await ops.deleteFolder(seen("Q1/Roadmap"), "reparent")) as FilesTrashedFolder
      expect(server.live(WS, "Q1/Roadmap/a.txt")).toBeNull()
      expect(undo).toMatchObject({
        id: serverId,
        path: "Q1/Roadmap",
        trashedBy: server.userId,
        revision: server.folders.get(serverId)!.revision,
      })
      expect(await ops.restoreFolder!(undo)).toEqual({ restoredEntries: 1 })
      expect(server.live(WS, "Q1/Roadmap/a.txt")).not.toBeNull()
      // The deletion it would undo is over, and so is the next one somebody made.
      expect(await codeOf(ops.restoreFolder!(undo))).toBe("team_files_changed_since_trashed")

      const again = (await ops.deleteFolder(seen("Q1/Roadmap"), "reparent")) as FilesTrashedFolder
      expect(await codeOf(ops.restoreFolder!(undo))).toBe("team_files_changed_since_trashed")
      expect(await ops.purgeFolder!(again)).toEqual({ purgedEntries: 1 })
      expect(server.folders.has(serverId)).toBe(false)
    })

    it("acts on the folder that was chosen, never on another one at its path (F02)", async () => {
      const { ops, server, client, seen } = setup()
      server.seed(WS, "Docs/old.txt", bytesOf("old"))
      const chosen = seen("Docs")
      // Before the person confirms, a teammate renames it and makes a new folder of that name.
      await client.updateFolder(WS, chosen.seen!.serverId, { path: "Archive", baseRevision: 1 })
      server.seed(WS, "Docs/new.txt", bytesOf("new"))

      expect(await codeOf(ops.deleteFolder(chosen, "reparent"))).toBe("team_files_folder_changed")
      expect(await codeOf(ops.renameFolder(chosen, "Papers"))).toBe("team_files_folder_changed")
      expect(await codeOf(ops.moveFolder(chosen, teamFolderId(WS, "Archive")))).toBe(
        "team_files_folder_changed"
      )
      expect(server.live(WS, "Docs/new.txt")).not.toBeNull()
      expect(server.live(WS, "Archive/old.txt")).not.toBeNull()
      // A folder nobody has seen the identity of is not guessed from its path.
      const unseen = { id: chosen.id, name: chosen.name }
      expect(await codeOf(ops.deleteFolder(unseen, "reparent"))).toBe("team_files_folder_changed")
      expect(server.live(WS, "Docs/new.txt")).not.toBeNull()
    })

    it("does not delete a folder that got a file the person has not seen (F02)", async () => {
      const { ops, server, seen } = setup()
      server.seed(WS, "Docs/a.txt", bytesOf("a"))
      const chosen = seen("Docs")
      server.seed(WS, "Docs/b.txt", bytesOf("b"))
      expect(await codeOf(ops.deleteFolder(chosen, "reparent"))).toBe("team_files_folder_changed")
      expect(server.live(WS, "Docs/b.txt")).not.toBeNull()
    })

    it("resolves upload collisions via onConflict: new-version, keep-both, and skip (F08)", async () => {
      const { ops, server } = setup()
      server.seed(WS, "spec.txt", bytesOf("v1"))

      // 1. Upload as new version
      await ops.upload(new File(["v2"], "spec.txt", { type: "text/plain" }), {
        onConflict: async () => "new-version",
      })
      expect(new TextDecoder().decode(server.read(WS, "spec.txt")!)).toBe("v2")

      // 2. Keep both (creates numbered sibling)
      await ops.upload(new File(["copy"], "spec.txt", { type: "text/plain" }), {
        onConflict: async () => "keep-both",
      })
      expect(new TextDecoder().decode(server.read(WS, "spec (1).txt")!)).toBe("copy")
      expect(new TextDecoder().decode(server.read(WS, "spec.txt")!)).toBe("v2")

      // 3. Skip throws FilesUploadSkippedError without overwriting
      await expect(
        ops.upload(new File(["skip"], "spec.txt", { type: "text/plain" }), {
          onConflict: async () => "skip",
        })
      ).rejects.toMatchObject({ name: "FilesUploadSkippedError" })
      expect(new TextDecoder().decode(server.read(WS, "spec.txt")!)).toBe("v2")
    })

    it("renames, moves and trashes a folder that holds files on the server", async () => {
      const { ops, server, seen } = setup()
      server.seed(WS, "Docs/a.txt", bytesOf("a"))
      await ops.renameFolder(seen("Docs"), "Papers")
      expect(server.live(WS, "Papers/a.txt")).not.toBeNull()
      await ops.moveFolder(seen("Papers"), teamFolderId(WS, "Old"))
      expect(server.live(WS, "Old/Papers/a.txt")).not.toBeNull()
      // Moving into its own parent changes nothing.
      const before = server.requests.length
      await ops.moveFolder(seen("Old/Papers"), teamFolderId(WS, "Old"))
      expect(server.requests.length).toBe(before)
      await ops.deleteFolder(seen("Old/Papers"), "reparent")
      expect(server.live(WS, "Old/Papers/a.txt")).toBeNull()
    })

    it("refuses a folder name with a slash", async () => {
      const { ops } = setup()
      expect(await codeOf(ops.createFolder("a/b", teamFolderId(WS, "")))).toBe(
        "team_files_bad_name"
      )
    })
  })

  describe("bytes and versions", () => {
    it("downloads the current version, verified, under the file's name", async () => {
      const { ops, server, card } = setup()
      server.seed(WS, "Docs/a.txt", bytesOf("hello"), "text/plain")
      const progress: number[] = []
      const payload = await ops.payloadFor(card("Docs/a.txt"), {
        onProgress: ({ loadedBytes }) => progress.push(loadedBytes),
      })
      expect(payload!.filename).toBe("a.txt")
      expect(payload!.blob.type).toBe("text/plain")
      expect(await payload!.blob.text()).toBe("hello")
      expect(progress.at(-1)).toBe(5)
    })

    it("words a digest mismatch as an integrity failure", async () => {
      const { ops, server, card } = setup()
      server.seed(WS, "a.txt", bytesOf("hello"))
      const entry = card("a.txt")
      server.blobs.set(entry.team!.version.id, bytesOf("HELLO"))
      expect(await codeOf(ops.payloadFor(entry))).toBe("team_files_integrity")
    })

    it("lists versions newest first, downloads an older one and promotes it", async () => {
      const { ops, server, card, onChanged } = setup()
      server.seed(WS, "a.txt", bytesOf("one"))
      server.seed(WS, "a.txt", bytesOf("two"))
      const entry = card("a.txt")
      const versions = await ops.listVersions!(entry)
      expect(versions).toHaveLength(2)
      expect(versions[0]!.current).toBe(true)
      const older = versions[1]!
      expect(await (await ops.downloadVersion!(entry, older)).blob.text()).toBe("one")

      await ops.promoteVersion!(entry, older)
      expect(new TextDecoder().decode(server.read(WS, "a.txt")!)).toBe("one")
      const after = await ops.listVersions!(card("a.txt"))
      expect(after).toHaveLength(3)
      expect(after[0]!.promotedFrom).toBe(older.id)
      expect(onChanged).toHaveBeenCalled()
    })

    it("reports a promote over a version it did not read as a conflict", async () => {
      const { ops, server, card } = setup()
      server.seed(WS, "a.txt", bytesOf("one"))
      server.seed(WS, "a.txt", bytesOf("two"))
      const stale = card("a.txt")
      const [, older] = await ops.listVersions!(stale)
      server.seed(WS, "a.txt", bytesOf("three"))
      expect(await codeOf(ops.promoteVersion!(stale, older!))).toBe("team_files_conflict")
    })

    it("holds promote back where changes are held back", async () => {
      const { ops, server, card } = setup({ write: TEAM_FILES_HELD_BACK.phone })
      server.seed(WS, "a.txt", bytesOf("one"))
      const entry = card("a.txt")
      const [version] = await ops.listVersions!(entry)
      expect(await codeOf(ops.promoteVersion!(entry, version!))).toBe("team_files_held_back")
    })

    it("refuses oversized historical version downloads before any network call (F03)", async () => {
      const { ops, server, card } = setup({ maxTransferBytes: 4 })
      server.seed(WS, "big.bin", bytesOf("12345678"))
      const entry = card("big.bin")
      const [version] = await ops.listVersions!(entry)
      server.requests.length = 0
      expect(await codeOf(ops.downloadVersion!(entry, version!))).toBe("team_files_page_too_large")
      expect(server.requests).toEqual([])
    })

    it("reports partial batch trash outcomes and still refreshes succeeded items (F02)", async () => {
      const { ops, server, card, onChanged } = setup()
      server.seed(WS, "a.txt", bytesOf("a"))
      server.seed(WS, "b.txt", bytesOf("b"))
      server.seed(WS, "c.txt", bytesOf("c"))
      const a = card("a.txt")
      const staleB = card("b.txt")
      const c = card("c.txt")
      // Advance b.txt's revision so item 2 conflicts while 1 and 3 succeed.
      server.seed(WS, "b.txt", bytesOf("b2"))

      let caught: unknown
      try {
        await ops.trash([a, staleB, c])
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(FilesBackendError)
      expect((caught as { name: string }).name).toBe("FilesBatchError")
      expect((caught as { succeeded: unknown[] }).succeeded).toHaveLength(2)
      expect((caught as { failed: unknown[] }).failed).toHaveLength(1)
      expect(server.live(WS, "a.txt")).toBeNull()
      expect(server.live(WS, "b.txt")).not.toBeNull()
      expect(server.live(WS, "c.txt")).toBeNull()
      expect(onChanged).toHaveBeenCalled()
    })

    it("empties the Trash it counted: folders too, not what came later nor what a run pins (F03)", async () => {
      const { ops, server, client, card, seen } = setup()
      const a = server.seed(WS, "a.txt", bytesOf("a"))
      const b = server.seed(WS, "b.txt", bytesOf("b"))
      await client.pin(WS, a.currentVersion.id, "run_1")
      await ops.trash([card("a.txt"), card("b.txt")])
      server.seedFolder(WS, "Hollow")
      await ops.deleteFolder(seen("Hollow"), "reparent")
      const summary = await ops.trashSummary!()
      expect(summary).toMatchObject({ files: 2, folders: 1, pinned: 1 })
      const late = server.seed(WS, "late.txt", bytesOf("l"))
      await ops.trash([card("late.txt")])
      const emptied = await ops.emptyTrash!(summary)
      expect(emptied).toEqual({ purged: 1, purgedFolders: 1, skippedPinned: 1 })
      expect(server.entries.has(late.id)).toBe(true)
      expect(server.entries.has(a.id)).toBe(true)
      expect(server.entries.has(b.id)).toBe(false)
    })

    it("preserves upload precondition and uploadId across retries via attemptState (A06)", async () => {
      const { ops, server } = setup()
      const attemptState: Record<string, unknown> = {}
      const file = new File(["mine-v1"], "report.txt", { type: "text/plain" })
      await ops.upload(file, { attemptState })
      expect(attemptState.uploadId).toBeDefined()
      // Teammate updates the file after our server commit succeeded.
      server.seed(WS, "report.txt", bytesOf("teammate-v2"))
      // Retrying the same task recovers v1 and leaves teammate's v2 current.
      await ops.upload(file, { attemptState })
      expect(new TextDecoder().decode(server.read(WS, "report.txt")!)).toBe("teammate-v2")
    })
  })
})
