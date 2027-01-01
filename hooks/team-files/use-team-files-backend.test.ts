import { File as NodeFile } from "node:buffer"

import { act, renderHook, waitFor } from "@testing-library/react"

import type { OrgCapabilities, OrgCapabilitiesResult } from "@/lib/collab/capabilities"
import { capabilitiesFor } from "@/lib/files-library/ops"
import { teamFolderId } from "@/lib/files-library/team-section"
import type { FilesLens, FilesTeamSection } from "@/types/files-library/places"
import { TeamFilesClient } from "@/lib/team-files/client"
import { TEAM_FILES_HELD_BACK } from "@/lib/team-files/files-entries"
import { FakeTeamFilesServer } from "@/lib/team-files/testing/fake-team-files-server"

import {
  TEAM_FILES_PAGE_MAX_BYTES,
  TEAM_FILES_PREVIEW_MAX_BYTES,
  teamPlaceCapabilities,
  useTeamFilesBackend,
} from "./use-team-files-backend"
import { forgetTeamWorkspaces } from "@/lib/team-files/session"
import { notifyCollabScopeChanged } from "@/lib/collab/scope-events"

const ORG = "org_acme00000000000000000"
const WS = "ws_design"
const bytes = (text: string) => new TextEncoder().encode(text)

function capabilities(state: string, role: string | null) {
  return async (): Promise<OrgCapabilitiesResult> => ({
    status: "ready",
    capabilities: {
      features: { "team-files": { state } },
      standing: { workspaceRole: role },
    } as unknown as OrgCapabilities,
  })
}

function setup(
  role: "viewer" | "member" | "maintainer" | null = "member",
  state = "available",
  now?: () => number
) {
  const server = new FakeTeamFilesServer({
    orgId: ORG,
    ...(now ? { now } : {}),
    workspaces: [{ id: WS, name: "Design", ...(role ? { role } : {}) }],
  })
  const context = server.collabContext()
  const deps = {
    resolveContext: async () => context,
    fetchCapabilities: capabilities(state, role),
    phone: false,
    refreshIntervalMs: 60_000,
  }
  return { server, deps }
}

const place = (path = "", trash = false): FilesTeamSection => ({
  kind: "team",
  workspaceId: WS,
  path,
  ...(trash ? { trash: true } : {}),
})

beforeEach(() => forgetTeamWorkspaces())

describe("teamPlaceCapabilities", () => {
  const workspace = (
    role: "maintainer" | "member" | "viewer" | null,
    featureState = "available" as const
  ) => ({
    id: WS,
    name: "Design",
    role,
    featureState,
    archived: false,
  })

  it("previews in place under the page's ceilings and holds back what the first version lacks", () => {
    const caps = teamPlaceCapabilities(workspace("maintainer"), false)
    expect(caps).toMatchObject({
      open: "preview",
      maxTransferBytes: TEAM_FILES_PAGE_MAX_BYTES,
      maxPreviewBytes: TEAM_FILES_PREVIEW_MAX_BYTES,
      write: true,
      deleteForever: true,
      organize: TEAM_FILES_HELD_BACK.organize,
      duplicate: TEAM_FILES_HELD_BACK.duplicate,
      useInChat: true,
      share: TEAM_FILES_HELD_BACK.share,
      createDocuments: TEAM_FILES_HELD_BACK.createDocuments,
    })
    expect(TEAM_FILES_PREVIEW_MAX_BYTES).toBe(50 * 1024 * 1024)
    expect(TEAM_FILES_PAGE_MAX_BYTES).toBe(2 * 1024 * 1024 * 1024)
  })

  it("lifts the 2 GiB transfer ceiling and enables Save As when streaming is supported (F03)", () => {
    const caps = teamPlaceCapabilities(workspace("member"), false, true)
    expect(caps.maxTransferBytes).toBeUndefined()
    expect(caps.saveAs).toBe(true)
    expect(caps.maxPreviewBytes).toBe(TEAM_FILES_PREVIEW_MAX_BYTES)
  })

  it("leaves ending files for good to a Maintainer", () => {
    expect(teamPlaceCapabilities(workspace("member"), false)).toMatchObject({
      write: true,
      deleteForever: TEAM_FILES_HELD_BACK.maintainer,
    })
  })

  it("reads only for a Viewer, in a read-only rollout and on a phone", () => {
    expect(teamPlaceCapabilities(workspace("viewer"), false)).toMatchObject({
      write: TEAM_FILES_HELD_BACK.viewer,
      deleteForever: TEAM_FILES_HELD_BACK.viewer,
    })
    expect(teamPlaceCapabilities(workspace("maintainer", "read-only" as never), false).write).toBe(
      TEAM_FILES_HELD_BACK.readOnly
    )
    expect(teamPlaceCapabilities(workspace("maintainer"), true).write).toBe(
      TEAM_FILES_HELD_BACK.phone
    )
  })

  it("lets the server decide when the role is unknown", () => {
    expect(teamPlaceCapabilities(undefined, false)).toMatchObject({
      write: true,
      deleteForever: true,
    })
    expect(teamPlaceCapabilities(workspace(null), false)).toMatchObject({
      write: true,
      deleteForever: true,
    })
  })
})

describe("useTeamFilesBackend", () => {
  it("lists the folder in view with its subfolders and the folder chain", async () => {
    const { server, deps } = setup()
    server.seed(WS, "Docs/plan.pdf", bytes("p"), "application/pdf")
    server.seed(WS, "Docs/Old/x.txt", bytes("x"))
    server.seed(WS, "top.txt", bytes("t"))
    const { result } = renderHook(() => useTeamFilesBackend(place("Docs"), "suggested", deps))
    expect(result.current.source.entries).toBeUndefined()
    await waitFor(() => expect(result.current.source.entries).toHaveLength(1))
    expect(result.current.source.entries![0]).toMatchObject({
      title: "plan.pdf",
      folderId: teamFolderId(WS, "Docs"),
    })
    expect(result.current.source.folders.map((folder) => [folder.id, folder.name])).toEqual([
      [teamFolderId(WS, ""), "Design"],
      [teamFolderId(WS, "Docs"), "Docs"],
      [teamFolderId(WS, "Docs/Old"), "Old"],
    ])
    expect(result.current.ops.mode).toBe("team")
  })

  it("lists the workspace's Trash", async () => {
    const { server, deps } = setup()
    const entry = server.seed(WS, "Docs/a.txt", bytes("a"))
    server.seed(WS, "b.txt", bytes("b"))
    server.entries.get(entry.id)!.entry.trashedAt = 5
    const { result } = renderHook(() => useTeamFilesBackend(place("", true), "suggested", deps))
    await waitFor(() => expect(result.current.source.entries).toHaveLength(1))
    expect(result.current.source.entries![0]).toMatchObject({ title: "a.txt", trashedAt: 5 })
  })

  it.each<[FilesLens, string[]]>([
    ["suggested", ["agent.txt", "mine.txt", "theirs.txt"]],
    ["mine", ["mine.txt"]],
    ["shared", ["theirs.txt"]],
    ["ai", ["agent.txt"]],
  ])("asks the server for the %s lens's view", async (lens, names) => {
    const { server, deps } = setup()
    server.seed(WS, "mine.txt", bytes("1"))
    server.seed(WS, "theirs.txt", bytes("2"), "text/plain", { userId: "usr_other" })
    server.seed(WS, "agent.txt", bytes("3"), "text/plain", { method: "agent" })
    const { result } = renderHook(() => useTeamFilesBackend(place(), lens, deps))
    await waitFor(() => expect(result.current.source.entries).toBeDefined())
    expect(result.current.source.entries!.map((entry) => entry.title).sort()).toEqual(names)
  })

  it("says signed-out without a collaboration session and refuses changes", async () => {
    const deps = {
      resolveContext: async () => null,
      phone: false,
      refreshIntervalMs: 60_000,
    }
    const { result } = renderHook(() => useTeamFilesBackend(place(), "suggested", deps))
    await waitFor(() => expect(result.current.source.error).toBe("team_files_signed_out"))
    expect(result.current.source.entries).toBeUndefined()
    expect(result.current.ops.capabilities.write).toBe(TEAM_FILES_HELD_BACK.readOnly)
  })

  it("reports a failed read as a worded code and recovers on the next read", async () => {
    const { server, deps } = setup()
    server.seed(WS, "a.txt", bytes("a"))
    server.failNext(1, 403, /team-files\?/)
    const { result } = renderHook(() => useTeamFilesBackend(place(), "suggested", deps))
    await waitFor(() => expect(result.current.source.error).toBe("team_files_forbidden"))
    await act(() => result.current.source.refresh!())
    expect(result.current.source.error).toBeUndefined()
    expect(result.current.source.entries).toHaveLength(1)
  })

  it("reads again when the window regains focus", async () => {
    const { server, deps } = setup()
    const { result } = renderHook(() => useTeamFilesBackend(place(), "suggested", deps))
    await waitFor(() => expect(result.current.source.entries).toEqual([]))
    server.seed(WS, "late.txt", bytes("l"))
    act(() => {
      window.dispatchEvent(new Event("focus"))
    })
    await waitFor(() => expect(result.current.source.entries).toHaveLength(1))
  })

  it("creates persistent folders immediately on the server with metadata even while empty (F09)", async () => {
    const { server, deps } = setup()
    const { result } = renderHook(() => useTeamFilesBackend(place(), "suggested", deps))
    await waitFor(() => expect(result.current.source.entries).toEqual([]))
    await waitFor(() => expect(result.current.ops.capabilities.write).toBe(true))
    let id = ""
    await act(async () => {
      id = await result.current.ops.createFolder("Plans", teamFolderId(WS, ""))
    })
    await waitFor(() =>
      expect(result.current.source.folders.some((folder) => folder.id === id)).toBe(true)
    )
    expect(result.current.source.pendingFolderIds?.has(id)).toBe(false)
    expect(result.current.source.folderMeta?.get(id)).toMatchObject({
      path: "Plans",
      restricted: false,
      canAccess: true,
    })
    expect(server.liveFolder(WS, "Plans")).not.toBeNull()

    await act(() =>
      // jsdom's File has no `arrayBuffer`; a browser's (and Node's) does.
      result.current.ops.upload(new NodeFile(["x"], "a.txt") as unknown as File, { folderId: id })
    )
    expect(server.live(WS, "Plans/a.txt")).not.toBeNull()
  })

  it("holds changes back for a Viewer", async () => {
    const { deps } = setup("viewer")
    const { result } = renderHook(() => useTeamFilesBackend(place(), "suggested", deps))
    await waitFor(() =>
      expect(result.current.ops.capabilities.write).toBe(TEAM_FILES_HELD_BACK.viewer)
    )
  })

  it("clears stale entries and pending folders immediately when a refresh returns 403 (F01)", async () => {
    const { server, deps } = setup()
    server.seed(WS, "secret.txt", bytes("s"))
    const { result } = renderHook(() => useTeamFilesBackend(place(), "suggested", deps))
    await waitFor(() => expect(result.current.source.entries).toHaveLength(1))

    server.failNext(1, 403, /team-files/)
    await act(() => result.current.source.refresh!())
    expect(result.current.source.error).toBe("team_files_forbidden")
    expect(result.current.source.entries).toBeUndefined()
  })

  it("drops late responses and clears listing immediately on collab scope change (A01)", async () => {
    const { server, deps } = setup()
    server.seed(WS, "old-org.txt", bytes("old"))
    let switching = false
    const resolvers: Array<(value: null) => void> = []
    const firstContext = await deps.resolveContext()
    const switchingDeps = {
      ...deps,
      resolveContext: async () => {
        if (!switching) return firstContext
        return new Promise<null>((resolve) => {
          resolvers.push(resolve)
        })
      },
    }
    const { result } = renderHook(() => useTeamFilesBackend(place(), "suggested", switchingDeps))
    await waitFor(() => expect(result.current.source.entries).toHaveLength(1))

    // Trigger scope transition (e.g. org switch / sign-out) before new session resolves.
    switching = true
    act(() => notifyCollabScopeChanged())
    await waitFor(() => expect(result.current.source.entries).toBeUndefined())

    await act(async () => {
      for (const resolve of resolvers) resolve(null)
    })
    await waitFor(() => expect(result.current.source.error).toBe("team_files_signed_out"))
    expect(result.current.source.entries).toBeUndefined()
  })

  it("reconciles a deletion from an earlier page before accepting the new snapshot", async () => {
    const { server, deps } = setup()
    const gone = server.seed(WS, "a.txt", bytes("1"))
    server.seed(WS, "b.txt", bytes("2"))
    const { result } = renderHook(() =>
      useTeamFilesBackend(place(), "suggested", { ...deps, pageLimit: 1 })
    )
    await waitFor(() => expect(result.current.source.hasMoreEntries).toBe(true))
    server.entries.get(gone.id)!.entry.trashedAt = 1
    server.seed(WS, "c.txt", bytes("3"))
    await act(() => result.current.source.loadMoreEntries!())
    expect(result.current.source.entries!.map((entry) => entry.title)).toEqual(["b.txt", "c.txt"])
  })

  it("keeps discarded folders when appending a page of trashed files", async () => {
    const { server, deps } = setup()
    server.seedFolder(WS, "Discarded").trashedAt = 4
    for (const name of ["first", "second"]) {
      const entry = server.seed(WS, name, bytes("1"))
      server.entries.get(entry.id)!.entry.trashedAt = 5
    }
    const { result } = renderHook(() =>
      useTeamFilesBackend(place("", true), "suggested", { ...deps, pageLimit: 1 })
    )
    await waitFor(() => expect(result.current.source.hasMoreEntries).toBe(true))
    await act(() => result.current.source.loadMoreEntries!())
    expect(result.current.source.entries).toHaveLength(2)
    expect(result.current.source.trashedFolders?.map((folder) => folder.name)).toEqual([
      "Discarded",
    ])
  })

  it("paints page 1 immediately, loads more on demand with reconciliation, and coalesces idle refreshes (F04/A13/A14)", async () => {
    const { server, deps } = setup()
    server.seed(WS, "a.txt", bytes("1"))
    server.seed(WS, "b.txt", bytes("2"))
    server.seed(WS, "c.txt", bytes("3"))
    const { result } = renderHook(() =>
      useTeamFilesBackend(place(), "suggested", { ...deps, pageLimit: 2 })
    )
    await waitFor(() => expect(result.current.source.entries).toHaveLength(2))
    expect(result.current.source.hasMoreEntries).toBe(true)

    // Page 1 painted with just 1 listing request (did not wait for tail pages).
    const listRequestsAfterPage1 = server.requests.filter((r) =>
      r.startsWith(`GET /v1/orgs/${ORG}/workspaces/${WS}/team-files`)
    ).length
    expect(listRequestsAfterPage1).toBe(1)

    // Rename c.txt -> aa.txt before loading page 2 so reconciliation must surface it.
    const cId = server.live(WS, "c.txt")!.id
    server.entries.get(cId)!.entry.path = "aa.txt"
    server.entries.get(cId)!.entry.name = "aa.txt"
    server.entries.get(cId)!.changeSeq = server.currentSeq(WS) + 1

    await act(() => result.current.source.loadMoreEntries!())
    expect(result.current.source.hasMoreEntries).toBe(false)
    expect(result.current.source.entries!.map((e) => e.title).sort()).toEqual([
      "a.txt",
      "aa.txt",
      "b.txt",
    ])

    // Idle focus refresh names what it holds and coalesces duplicate events.
    const beforeFocus = server.requests.length
    act(() => {
      window.dispatchEvent(new Event("focus"))
      window.dispatchEvent(new Event("focus"))
    })
    await waitFor(() => expect(server.requests.length).toBeGreaterThan(beforeFocus))
    const focusListCalls = server.requests.slice(beforeFocus).filter((r) => r.includes("since="))
    expect(focusListCalls).toHaveLength(1)
  })

  it("reads the listing again when access to something in it has run out", async () => {
    let clock = 1_000
    const { server, deps } = setup("member", "available", () => clock)
    const vault = server.seedFolder(WS, "Vault", { restricted: true })
    server.grants.set("grant_1", {
      id: "grant_1",
      workspaceId: WS,
      resourceKind: "folder",
      resourceId: vault.id,
      granteeUserId: server.userId,
      permission: "read",
      grantedByUserId: null,
      grantedAt: 1,
      expiresAt: 2_000,
    })
    const { result } = renderHook(() => useTeamFilesBackend(place(), "suggested", deps))
    const vaultId = teamFolderId(WS, "Vault")
    await waitFor(() =>
      expect(result.current.source.folderMeta?.get(vaultId)).toMatchObject({ access: "read" })
    )
    const seq = server.currentSeq(WS)
    clock = 2_000
    act(() => void window.dispatchEvent(new Event("focus")))
    await waitFor(() =>
      expect(result.current.source.folderMeta?.get(vaultId)).toMatchObject({ access: "none" })
    )
    expect(server.currentSeq(WS)).toBe(seq)
  })

  it("rejects folder delete when a file was added after the listing snapshot (F09)", async () => {
    const { server, deps } = setup()
    server.seed(WS, "Docs/a.txt", bytes("a"))
    const { result } = renderHook(() => useTeamFilesBackend(place(), "suggested", deps))
    await waitFor(() =>
      expect(result.current.source.folders.some((f) => f.id === teamFolderId(WS, "Docs"))).toBe(
        true
      )
    )
    // Teammate uploads Docs/new.txt after our snapshot.
    server.seed(WS, "Docs/new.txt", bytes("new"))
    await expect(
      result.current.ops.deleteFolder(teamFolderId(WS, "Docs"), "cascade")
    ).rejects.toThrow("team_files_folder_changed")
    expect(server.live(WS, "Docs/new.txt")).not.toBeNull()
  })

  it("lists grant-backed shared files and folders in the Shared with me view (F10b)", async () => {
    const { server, deps } = setup()
    const client = new TeamFilesClient({ transport: server.personTransport(), orgId: ORG })
    const entry = server.seed(WS, "Reports/q4.pdf", bytes("pdf"), "application/pdf")
    const folder = await client.createFolder(WS, { path: "SharedDeck" })
    await client.upsertGrant(WS, {
      resourceKind: "entry",
      resourceId: entry.id,
      granteeUserId: server.userId,
      permission: "read",
    })
    await client.upsertGrant(WS, {
      resourceKind: "folder",
      resourceId: folder.id,
      granteeUserId: server.userId,
      permission: "write",
    })

    const { result } = renderHook(() =>
      useTeamFilesBackend(
        { kind: "team", workspaceId: "", path: "", sharedWithMe: true },
        "suggested",
        deps
      )
    )
    await waitFor(() => expect(result.current.source.entries).toHaveLength(1))
    expect(result.current.source.entries![0]).toMatchObject({
      title: "q4.pdf",
      sharedWithMe: true,
      team: expect.objectContaining({
        sharedGrant: expect.objectContaining({ permission: "read", workspaceName: "Design" }),
      }),
    })
    expect(
      result.current.source.folders.some(
        (f) => f.id === teamFolderId(WS, "SharedDeck") && f.name.includes("SharedDeck")
      )
    ).toBe(true)
  })

  it("searches across nested subfolders via server searchWorkspace and toggles to searchOrg (F10a)", async () => {
    const { server, deps } = setup()
    server.seed(WS, "Deep/Nested/budget-2026.xlsx", bytes("x"))
    const { result } = renderHook(() =>
      useTeamFilesBackend(place(""), "suggested", {
        ...deps,
        search: "budget",
        searchScope: "workspace",
        searchDebounceMs: 0,
      })
    )
    await waitFor(() =>
      expect(
        result.current.source.entries?.some((entry) => entry.title === "budget-2026.xlsx")
      ).toBe(true)
    )
    const hit = result.current.source.entries!.find((e) => e.title === "budget-2026.xlsx")!
    expect(result.current.source.contentMatches?.has(hit.key)).toBe(true)
    expect(result.current.source.searchSnippets?.get(hit.key)).toBe("Deep/Nested")
  })

  describe("what may be done with each item (F04)", () => {
    const allowed = (result: { current: ReturnType<typeof useTeamFilesBackend> }, title: string) =>
      capabilitiesFor(result.current.ops, {
        entries: result.current.source.entries!.filter((entry) => entry.title === title),
      })
    const grant = (
      server: FakeTeamFilesServer,
      resourceKind: "entry" | "folder",
      resourceId: string,
      permission: "read" | "write"
    ) =>
      server.grants.set(`g_${resourceId}`, {
        id: `g_${resourceId}`,
        workspaceId: WS,
        resourceKind,
        resourceId,
        granteeUserId: server.userId,
        permission,
        grantedByUserId: "usr_ada",
        grantedAt: 1,
      })

    it("lets a Viewer change the one file they were given, where it stays", async () => {
      const { server, deps } = setup("viewer")
      server.seed(WS, "readme.md", bytes("r"))
      const given = server.seed(WS, "plan.md", bytes("p"))
      grant(server, "entry", given.id, "write")
      const { result } = renderHook(() => useTeamFilesBackend(place(), "suggested", deps))
      await waitFor(() => expect(result.current.source.entries).toHaveLength(2))
      await waitFor(() =>
        expect(allowed(result, "readme.md").write).toBe(TEAM_FILES_HELD_BACK.viewer)
      )
      expect(allowed(result, "plan.md")).toMatchObject({
        write: true,
        relocate: TEAM_FILES_HELD_BACK.folderAccess,
        deleteForever: TEAM_FILES_HELD_BACK.maintainer,
      })
      // The place itself takes nothing new from them.
      expect(result.current.ops.capabilities.createFiles).toBe(TEAM_FILES_HELD_BACK.viewer)

      const plan = result.current.source.entries!.find((entry) => entry.title === "plan.md")!
      await expect(result.current.ops.rename(plan, "x.md")).rejects.toMatchObject({
        code: "team_files_held_back",
        cause: TEAM_FILES_HELD_BACK.folderAccess,
      })
      await act(() => result.current.ops.trash([plan]))
      expect(server.live(WS, "plan.md")).toBeNull()
    })

    it("holds a member back in a restricted folder they may only read", async () => {
      const { server, deps } = setup("member")
      server.seed(WS, "Finance/q4.md", bytes("q"))
      const finance = server.liveFolder(WS, "Finance")!
      finance.restricted = true
      grant(server, "folder", finance.id, "read")
      const inside = renderHook(() => useTeamFilesBackend(place("Finance"), "suggested", deps))
      await waitFor(() => expect(inside.result.current.source.entries).toHaveLength(1))
      expect(inside.result.current.ops.capabilities.write).toBe(TEAM_FILES_HELD_BACK.readAccess)
      expect(allowed(inside.result, "q4.md").write).toBe(TEAM_FILES_HELD_BACK.readAccess)

      const above = renderHook(() => useTeamFilesBackend(place(), "suggested", deps))
      await waitFor(() => expect(above.result.current.source.folderMeta?.size).toBe(1))
      expect(above.result.current.ops.capabilities.write).toBe(true)
      expect(
        capabilitiesFor(above.result.current.ops, { folderId: teamFolderId(WS, "Finance") })
      ).toMatchObject({
        write: TEAM_FILES_HELD_BACK.readAccess,
        relocate: TEAM_FILES_HELD_BACK.readAccess,
      })
    })

    it("sees a changed access though no file changed", async () => {
      const { server, deps } = setup("viewer")
      server.seed(WS, "Docs/a.md", bytes("a"))
      const { result } = renderHook(() => useTeamFilesBackend(place("Docs"), "suggested", deps))
      await waitFor(() => expect(result.current.source.entries).toHaveLength(1))
      grant(server, "folder", server.liveFolder(WS, "Docs")!.id, "write")
      act(() => void window.dispatchEvent(new Event("focus")))
      await waitFor(() => expect(result.current.ops.capabilities.write).toBe(true))
    })

    it("goes by the role where the server says nothing about access", async () => {
      const { server, deps } = setup("viewer")
      server.older = true
      server.seed(WS, "a.md", bytes("a"))
      const { result } = renderHook(() => useTeamFilesBackend(place(), "suggested", deps))
      await waitFor(() => expect(result.current.source.entries).toHaveLength(1))
      await waitFor(() => expect(allowed(result, "a.md").write).toBe(TEAM_FILES_HELD_BACK.viewer))
    })

    it("lets a shared file change by its grant, in its own workspace", async () => {
      const { server, deps } = setup("viewer")
      const shared = server.seed(WS, "Docs/shared.md", bytes("s"))
      grant(server, "entry", shared.id, "write")
      const { result } = renderHook(() =>
        useTeamFilesBackend(
          { kind: "team", workspaceId: "", path: "", sharedWithMe: true },
          "suggested",
          deps
        )
      )
      await waitFor(() => expect(result.current.source.entries).toHaveLength(1))
      expect(result.current.ops.capabilities.write).toBe(TEAM_FILES_HELD_BACK.sharedPlace)
      expect(allowed(result, "shared.md")).toMatchObject({
        write: true,
        relocate: TEAM_FILES_HELD_BACK.otherWorkspace,
      })
      await act(() => result.current.ops.trash(result.current.source.entries!))
      expect(server.live(WS, "Docs/shared.md")).toBeNull()
    })
  })

  it("names the restricted folder above the one that was opened (F06)", async () => {
    const { server, deps } = setup("member")
    server.seed(WS, "Finance/2026/q4.md", bytes("q"))
    const finance = server.liveFolder(WS, "Finance")!
    finance.restricted = true
    const { result } = renderHook(() =>
      useTeamFilesBackend(place("Finance/2026"), "suggested", deps)
    )
    await waitFor(() =>
      expect(result.current.source.restrictedFolder).toEqual({
        workspaceId: WS,
        folderId: finance.id,
        path: "Finance",
      })
    )
  })

  describe("what load more brought stays (F02)", () => {
    const shareMany = (server: FakeTeamFilesServer, count: number) => {
      for (let index = 0; index < count; index++) {
        const { id } = server.seed(WS, `s${index}.md`, bytes("s"))
        server.grants.set(`g${index}`, {
          id: `g${index}`,
          workspaceId: WS,
          resourceKind: "entry",
          resourceId: id,
          granteeUserId: server.userId,
          permission: "read",
          grantedByUserId: "usr_ada",
          grantedAt: count - index,
        })
      }
    }
    const shared: FilesTeamSection = { kind: "team", workspaceId: "", path: "", sharedWithMe: true }
    const titles = (result: { current: ReturnType<typeof useTeamFilesBackend> }) =>
      result.current.source.entries?.map((entry) => entry.title)

    it("through a refresh of Shared with me, without what was taken back", async () => {
      const { server, deps } = setup()
      shareMany(server, 5)
      const { result } = renderHook(() =>
        useTeamFilesBackend(shared, "suggested", { ...deps, pageLimit: 2 })
      )
      await waitFor(() => expect(titles(result)).toEqual(["s0.md", "s1.md"]))
      await act(() => result.current.source.loadMoreEntries!())
      expect(titles(result)).toEqual(["s0.md", "s1.md", "s2.md", "s3.md"])

      server.grants.get("g0")!.revokedAt = 9
      const before = server.requests.length
      act(() => void window.dispatchEvent(new Event("focus")))
      await waitFor(() => expect(titles(result)).toEqual(["s1.md", "s2.md", "s3.md", "s4.md"]))
      // One deep read, not a page at a time.
      expect(server.requests.length - before).toBe(1)
      expect(result.current.source.hasMoreEntries).toBe(false)
    })

    it("through a change in a folder and in the Trash", async () => {
      const { server, deps } = setup()
      for (const name of ["a", "b", "c", "d"]) server.seed(WS, `${name}.md`, bytes(name))
      const folder = renderHook(() =>
        useTeamFilesBackend(place(), "suggested", { ...deps, pageLimit: 1 })
      )
      await waitFor(() => expect(titles(folder.result)).toEqual(["a.md"]))
      await act(() => folder.result.current.source.loadMoreEntries!())
      await act(() => folder.result.current.ops.trash([folder.result.current.source.entries![0]!]))
      await waitFor(() => expect(titles(folder.result)).toEqual(["b.md", "c.md"]))

      await act(() => folder.result.current.ops.trash(folder.result.current.source.entries!))
      const trash = renderHook(() =>
        useTeamFilesBackend(place("", true), "suggested", { ...deps, pageLimit: 1 })
      )
      await waitFor(() => expect(titles(trash.result)).toHaveLength(1))
      await act(() => trash.result.current.source.loadMoreEntries!())
      await act(() => trash.result.current.source.refresh!())
      expect(titles(trash.result)).toHaveLength(2)
    })

    it("when a background refresh falls into it, or it into one", async () => {
      const { server, deps } = setup()
      shareMany(server, 4)
      const { result } = renderHook(() =>
        useTeamFilesBackend(shared, "suggested", { ...deps, pageLimit: 2 })
      )
      await waitFor(() => expect(titles(result)).toHaveLength(2))
      await act(async () => {
        const more = result.current.source.loadMoreEntries!()
        window.dispatchEvent(new Event("focus"))
        await more
      })
      expect(titles(result)).toHaveLength(4)

      shareMany(server, 6)
      await act(() => result.current.source.refresh!())
      expect(titles(result)).toHaveLength(4)
      await act(async () => {
        window.dispatchEvent(new Event("focus"))
        await result.current.source.loadMoreEntries!()
      })
      expect(titles(result)).toHaveLength(6)
    })
  })

  describe("paging a search", () => {
    const searching = (
      deps: ReturnType<typeof setup>["deps"],
      input: { search: string; searchScope?: "workspace" | "org" }
    ) =>
      renderHook(
        (props: { search: string; searchScope?: "workspace" | "org" }) =>
          useTeamFilesBackend(place(), "suggested", { ...deps, searchDebounceMs: 0, ...props }),
        { initialProps: input }
      )
    const matched = (result: { current: ReturnType<typeof useTeamFilesBackend> }) =>
      result.current.source.contentMatches?.size ?? 0
    const searches = (server: FakeTeamFilesServer) =>
      server.requests.filter((request) => request.includes("/search?"))

    it("reaches matches past the first hundred by the search's own cursor", async () => {
      const { server, deps } = setup()
      for (let index = 0; index < 205; index++) {
        server.seed(WS, `Deep/report-${String(index).padStart(3, "0")}.md`, bytes("r"))
      }
      const { result } = searching(deps, { search: "report" })
      await waitFor(() => expect(matched(result)).toBe(100))
      expect(result.current.source.hasMoreEntries).toBe(true)
      // Nothing is cut off, so nothing says so.
      expect(result.current.source.searchTruncated).toBeUndefined()

      await act(() => result.current.source.loadMoreEntries!())
      expect(matched(result)).toBe(200)
      // Two clicks before the page answers ask once.
      await act(async () => {
        await Promise.all([
          result.current.source.loadMoreEntries!(),
          result.current.source.loadMoreEntries!(),
        ])
      })
      expect(matched(result)).toBe(205)
      expect(result.current.source.hasMoreEntries).toBe(false)
      expect(searches(server)).toHaveLength(3)
      expect(searches(server).at(-1)).toContain("cursor=200")
      expect(result.current.source.entries!.some((e) => e.title === "report-204.md")).toBe(true)
    })

    it("offers no folder page under the matches of a finished search", async () => {
      const { server, deps } = setup()
      for (const name of ["a.txt", "b.txt", "c.txt"]) server.seed(WS, name, bytes(name))
      const { result, rerender } = searching({ ...deps, pageLimit: 1 } as typeof deps, {
        search: "b.txt",
      })
      await waitFor(() => expect(matched(result)).toBe(1))
      expect(result.current.source.hasMoreEntries).toBe(false)
      rerender({ search: "" })
      await waitFor(() => expect(result.current.source.hasMoreEntries).toBe(true))
    })

    it("drops a page of the scope that was left", async () => {
      const { server, deps } = setup()
      for (let index = 0; index < 150; index++) {
        server.seed(WS, `report-${String(index).padStart(3, "0")}.md`, bytes("r"))
      }
      const { result, rerender } = searching(deps, { search: "report" })
      await waitFor(() => expect(matched(result)).toBe(100))
      let late!: Promise<void>
      act(() => {
        late = result.current.source.loadMoreEntries!()
      })
      rerender({ search: "report", searchScope: "org" })
      await act(() => late)
      await waitFor(() => expect(matched(result)).toBe(100))
      expect(result.current.source.hasMoreEntries).toBe(true)
      expect(result.current.source.loadingMoreEntries).toBe(false)
      await act(() => result.current.source.loadMoreEntries!())
      expect(matched(result)).toBe(150)
      expect(searches(server).at(-1)).toContain(`/v1/orgs/${ORG}/team-files/search`)
    })

    it("keeps the matches when the next page fails, and retries that page", async () => {
      const { server, deps } = setup()
      for (let index = 0; index < 120; index++) {
        server.seed(WS, `report-${String(index).padStart(3, "0")}.md`, bytes("r"))
      }
      const { result } = searching(deps, { search: "report" })
      await waitFor(() => expect(matched(result)).toBe(100))
      server.failNext(1, 503, /\/search\?/)
      await act(() => result.current.source.loadMoreEntries!())
      expect(result.current.source.searchError).toBe("team_files_unavailable")
      expect(matched(result)).toBe(100)
      act(() => result.current.source.retrySearch!())
      await waitFor(() => expect(matched(result)).toBe(120))
      expect(result.current.source.searchError).toBeUndefined()
      expect(searches(server).at(-1)).toContain("cursor=100")
    })
  })
})
