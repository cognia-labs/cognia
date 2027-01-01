import type { TeamFilesItem } from "@/types/modules/ports/team-files-queries"

import { TeamFilesClient } from "./client"
import { createTeamFilesQueries, TEAM_FILES_REFRESH_MS } from "./queries"
import { forgetTeamWorkspaces, teamFilesSessionFor } from "./session"
import { FakeTeamFilesServer } from "./testing/fake-team-files-server"

const ORG = "org_acme00000000000000000"
const WS = "ws_design"
const bytes = (text: string) => new TextEncoder().encode(text)

function setup(role: "viewer" | "member" | "maintainer" = "member") {
  const server = new FakeTeamFilesServer({
    orgId: ORG,
    workspaces: [{ id: WS, name: "Design", role }],
  })
  const context = server.collabContext()
  const session = teamFilesSessionFor(context)
  const queries = createTeamFilesQueries({ resolveSession: async () => ({ session, context }) })
  const teammate = new TeamFilesClient({ transport: server.personTransport(), orgId: ORG })
  return { server, queries, teammate }
}

const paths = (items: readonly TeamFilesItem[]) => items.map((item) => `${item.kind} ${item.path}`)

beforeEach(() => forgetTeamWorkspaces())

describe("list", () => {
  it("pages through a folder and says where the files stood", async () => {
    const { server, queries } = setup()
    for (const name of ["a", "b", "c"]) server.seed(WS, `Docs/${name}.md`, bytes(name))
    server.seed(WS, "Docs/Deep/d.md", bytes("d"))
    const first = await queries.list({ workspaceId: WS, path: "Docs", limit: 2 })
    const rest = await queries.list({
      workspaceId: WS,
      path: "Docs",
      limit: 2,
      cursor: first.nextCursor!,
    })
    expect(paths([...first.items, ...rest.items]).sort()).toEqual([
      "entry Docs/a.md",
      "entry Docs/b.md",
      "entry Docs/c.md",
      "folder Docs/Deep",
    ])
    expect(rest.nextCursor).toBeUndefined()
    expect(rest.position).toBe(first.position)
    const everything = await queries.list({ workspaceId: WS, recursive: true })
    expect(paths(everything.items)).toContain("entry Docs/Deep/d.md")
  })

  it("tells an empty folder from one that is not there", async () => {
    const { queries, teammate } = setup()
    await teammate.createFolder(WS, { path: "Empty" })
    await expect(queries.list({ workspaceId: WS, path: "Empty" })).resolves.toMatchObject({
      items: [],
    })
    await expect(queries.list({ workspaceId: WS, path: "Gone" })).rejects.toMatchObject({
      code: "team_files_not_found",
    })
  })
})

describe("get", () => {
  it("finds a file and a folder by id wherever they went", async () => {
    const { server, queries, teammate } = setup()
    const entry = server.seed(WS, "Docs/a.md", bytes("a"), "text/markdown")
    await teammate.createFolder(WS, { path: "Plans" })
    await teammate.move(WS, entry.id, "Plans/2026/a.md", { baseRevision: 1 })
    await expect(queries.get({ workspaceId: WS, kind: "entry", id: entry.id })).resolves.toEqual({
      kind: "entry",
      workspaceId: WS,
      id: entry.id,
      name: "a.md",
      path: "Plans/2026/a.md",
      revision: 2,
      version: {
        id: entry.currentVersion.id,
        byteLength: 1,
        sha256: entry.currentVersion.sha256,
        mediaType: "text/markdown",
      },
    })
    const plans = server.liveFolder(WS, "Plans")!
    await expect(queries.get({ workspaceId: WS, kind: "folder", id: plans.id })).resolves.toEqual({
      kind: "folder",
      workspaceId: WS,
      id: plans.id,
      name: "Plans",
      path: "Plans",
      revision: 1,
      restricted: false,
    })
  })

  it("says what is in the Trash, and answers null for what is gone", async () => {
    const { server, queries, teammate } = setup("maintainer")
    const entry = server.seed(WS, "a.md", bytes("a"))
    const ref = { workspaceId: WS, kind: "entry", id: entry.id } as const
    const trashed = await teammate.trash(WS, entry.id, { baseRevision: 1 })
    await expect(queries.get(ref)).resolves.toMatchObject({ trashedAt: trashed.trashedAt })
    await teammate.purge(WS, entry.id)
    await expect(queries.get(ref)).resolves.toBeNull()
  })

  it("words a failed read, and a missing session, in the page's codes", async () => {
    const { server, queries } = setup()
    server.failNext(1, 503, /entries/)
    await expect(
      queries.get({ workspaceId: WS, kind: "entry", id: "tfe_1" })
    ).rejects.toMatchObject({ code: "team_files_unavailable" })
    await expect(
      createTeamFilesQueries({ resolveSession: async () => null }).get({
        workspaceId: WS,
        kind: "entry",
        id: "tfe_1",
      })
    ).rejects.toMatchObject({ code: "team_files_signed_out" })
  })
})

describe("allowedActions", () => {
  it("goes by the person's access to the item, not by their role", async () => {
    const { server, queries } = setup("viewer")
    const entry = server.seed(WS, "a.md", bytes("a"))
    const ref = { workspaceId: WS, kind: "entry", id: entry.id } as const
    await expect(queries.allowedActions(ref)).resolves.toMatchObject({
      change: false,
      deleteForever: false,
    })
    server.grants.set("g1", {
      id: "g1",
      workspaceId: WS,
      resourceKind: "entry",
      resourceId: entry.id,
      granteeUserId: server.userId,
      permission: "write",
      grantedByUserId: "usr_ada",
      grantedAt: 1,
    })
    await expect(queries.allowedActions(ref)).resolves.toMatchObject({
      change: true,
      deleteForever: false,
      manage: false,
    })
    await expect(queries.allowedActions({ ...ref, id: "tfe_gone" })).resolves.toBeNull()
  })
})

describe("subscribe", () => {
  beforeEach(() => jest.useFakeTimers())
  afterEach(() => jest.useRealTimers())
  const tick = () => jest.advanceTimersByTimeAsync(TEAM_FILES_REFRESH_MS)

  it("hears of each change once, from where it was left off", async () => {
    const { server, queries } = setup()
    server.seed(WS, "a.md", bytes("a"))
    const { position } = await queries.list({ workspaceId: WS })
    // Changed while nobody was listening.
    server.seed(WS, "b.md", bytes("b"))
    const changed = jest.fn()
    const stop = queries.subscribe({ workspaceId: WS, since: position }, { changed })
    await jest.advanceTimersByTimeAsync(0)
    expect(changed).toHaveBeenCalledTimes(1)
    await tick()
    expect(changed).toHaveBeenCalledTimes(1)
    server.seed(WS, "c.md", bytes("c"))
    await tick()
    expect(changed).toHaveBeenCalledTimes(2)
    const { position: now } = await queries.list({ workspaceId: WS })
    expect(changed).toHaveBeenLastCalledWith(now)
    stop()
    server.seed(WS, "d.md", bytes("d"))
    await tick()
    expect(changed).toHaveBeenCalledTimes(2)
  })

  it("starts from now without a position, and keeps it through a failed try", async () => {
    const { server, queries } = setup()
    server.seed(WS, "a.md", bytes("a"))
    const listener = { changed: jest.fn(), failed: jest.fn() }
    const stop = queries.subscribe({ workspaceId: WS }, listener)
    await jest.advanceTimersByTimeAsync(0)
    expect(listener.changed).not.toHaveBeenCalled()
    server.seed(WS, "b.md", bytes("b"))
    server.failNext(1, 503, /team-files/)
    await tick()
    expect(listener.failed).toHaveBeenCalledWith("team_files_unavailable")
    expect(listener.changed).not.toHaveBeenCalled()
    await tick()
    expect(listener.changed).toHaveBeenCalledTimes(1)
    stop()
  })
})
