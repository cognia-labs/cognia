import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex } from "@noble/hashes/utils.js"

import { encodeBase64 } from "@cognia/plugin-contract/lib/share/encoding"
import type { ToolSurfaceContext } from "@/lib/modules/manifest-types"

import {
  __setTeamFilesToolDepsForTesting,
  buildTeamFilesToolEntries,
  runTeamFilesTool,
  TEAM_FILES_READ_MAX_BYTES,
  TEAM_FILES_TOOL_NAMES as T,
  toolFamily,
  type TeamFilesToolDeps,
} from "./agent-tools"
import { teamFilesSessionFor, type TeamWorkspace } from "./session"
import { FakeTeamFilesServer } from "./testing/fake-team-files-server"
import type { WorkspaceIoDeps } from "./workspace-io"

const ORG = "org_acme00000000000000000"
const DESIGN: TeamWorkspace = {
  id: "ws_design",
  name: "Design",
  role: "member",
  featureState: "available",
  archived: false,
}
const OPS: TeamWorkspace = {
  id: "ws_ops",
  name: "Ops",
  role: "viewer",
  featureState: "read-only",
  archived: false,
}
const ROOT = "/runs/r1"
const CALL = { sessionId: "sess_1", executionRunId: "run_1" }
const text = (value: string) => new TextEncoder().encode(value)
const hex = (bytes: Uint8Array) => bytesToHex(sha256(bytes))

/** A run directory in memory, behind the Host's verified-write and chunked-read calls. */
function runDirectory() {
  const files = new Map<string, Uint8Array>()
  const temps = new Map<
    string,
    { relPath: string; bytes: number[]; size: number; hash: string; replace: boolean }
  >()
  let next = 0
  const io: WorkspaceIoDeps = {
    open: async (root, relPath, options) => {
      expect(root).toBe(ROOT)
      if (files.has(relPath) && !options.replace)
        throw new Error(`upload target already exists: ${relPath}`)
      const handleId = `h${++next}`
      temps.set(handleId, {
        relPath,
        bytes: [],
        size: options.expectedSize,
        hash: options.expectedSha256,
        replace: Boolean(options.replace),
      })
      return { handleId, path: relPath, expectedSize: options.expectedSize, chunkBytes: 64 * 1024 }
    },
    write: async (handleId, offset, bytes) => {
      const temp = temps.get(handleId)!
      if (offset !== temp.bytes.length) throw new Error("offset mismatch")
      temp.bytes.push(...bytes)
      return temp.bytes.length
    },
    commit: async (handleId) => {
      const temp = temps.get(handleId)!
      temps.delete(handleId)
      const bytes = Uint8Array.from(temp.bytes)
      if (bytes.length !== temp.size || hex(bytes) !== temp.hash)
        throw new Error("upload file hash mismatch")
      files.set(temp.relPath, bytes)
      return hex(bytes)
    },
    abort: async (handleId) => {
      temps.delete(handleId)
    },
    stat: async (_root, relPath) => {
      const bytes = files.get(relPath)
      if (bytes) return { exists: true, isDir: false, size: bytes.length, mtimeMs: 1 }
      const folder = [...files.keys()].some((path) => path.startsWith(`${relPath}/`))
      return { exists: folder, isDir: folder, size: 0, mtimeMs: null }
    },
    readChunk: async (_root, relPath, offset, length) => {
      const bytes = files.get(relPath)!
      const slice = bytes.subarray(offset, offset + length)
      return {
        dataBase64: encodeBase64(slice),
        offset,
        bytesRead: slice.length,
        size: bytes.length,
        eof: offset + slice.length >= bytes.length,
        version: "v1",
      }
    },
  }
  return { files, temps, io }
}

function setup(options: { signedOut?: boolean; root?: string | undefined } = {}) {
  const server = new FakeTeamFilesServer({
    orgId: ORG,
    workspaces: [
      { id: DESIGN.id, name: DESIGN.name },
      { id: OPS.id, name: OPS.name },
    ],
  })
  const context = server.collabContext()
  const run = runDirectory()
  const deps: TeamFilesToolDeps = {
    resolveSession: async () =>
      options.signedOut ? null : { session: teamFilesSessionFor(context), context },
    workspaces: async () => [DESIGN, OPS],
    runRoot: async () => ("root" in options ? options.root : ROOT),
    io: run.io,
    retryDelayMs: 0,
  }
  const call = (name: string, args: Record<string, unknown>) =>
    runTeamFilesTool(name, args, deps, CALL) as Promise<Record<string, unknown>>
  return { server, run, deps, call }
}

const surfaceContext = (host: ToolSurfaceContext["host"], sessionId = "sess_1") =>
  ({ host, session: sessionId ? { id: sessionId } : null }) as unknown as ToolSurfaceContext

afterEach(() => __setTeamFilesToolDepsForTesting(null))

describe("the team files tool surface", () => {
  const names = (surface: Awaited<ReturnType<typeof toolFamily.surface>>) =>
    surface?.tools.map((tool) => tool.name)

  it("offers every tool where a run has a working directory, and the reading ones elsewhere", async () => {
    const { deps } = setup()
    __setTeamFilesToolDepsForTesting(() => deps)
    const all = Object.values(T)
    expect(names(await toolFamily.surface(surfaceContext("desktop")))).toEqual(all)
    expect(names(await toolFamily.surface(surfaceContext("brain")))).toEqual(all)
    for (const host of ["mobile", "web"] as const) {
      expect(names(await toolFamily.surface(surfaceContext(host)))).toEqual([
        T.list,
        T.read,
        T.versions,
      ])
    }
  })

  it("offers nothing to the standalone CLI, a run with no conversation, or a person not signed in", async () => {
    const { deps } = setup()
    __setTeamFilesToolDepsForTesting(() => deps)
    expect(await toolFamily.surface(surfaceContext("cli"))).toBeNull()
    expect(await toolFamily.surface(surfaceContext("desktop", ""))).toBeNull()
    const signedOut = setup({ signedOut: true })
    __setTeamFilesToolDepsForTesting(() => signedOut.deps)
    expect(await toolFamily.surface(surfaceContext("desktop"))).toBeNull()
  })

  it("describes each tool with an object schema", () => {
    for (const entry of buildTeamFilesToolEntries({ workspaceTools: true })) {
      expect(entry.description.length).toBeGreaterThan(20)
      expect(entry.jsonSchema).toMatchObject({ type: "object", additionalProperties: false })
    }
  })
})

describe("reading team files", () => {
  it("lists the workspaces, a folder's files and folders, a view and the Trash", async () => {
    const { server, call } = setup()
    server.seed(DESIGN.id, "reports/q3.csv", text("a,b\n"), "text/csv")
    server.seed(DESIGN.id, "reports/old/q2.csv", text("x"), "text/csv")
    server.seed(DESIGN.id, "reports/agent.md", text("# hi"), "text/markdown", { method: "agent" })
    expect(await call(T.list, {})).toEqual({
      ok: true,
      workspaces: [
        { id: "ws_design", name: "Design", role: "member" },
        { id: "ws_ops", name: "Ops", role: "viewer", readOnly: true },
      ],
    })
    const listed = await call(T.list, { location: "team:Design/reports/" })
    expect(listed).toMatchObject({ ok: true, workspace: { id: "ws_design" }, folder: "reports/" })
    expect(
      (listed.items as { kind: string; path: string }[]).map((item) => [item.kind, item.path])
    ).toEqual([
      ["file", "reports/agent.md"],
      ["folder", "reports/old/"],
      ["file", "reports/q3.csv"],
    ])
    // An empty folder is a folder; a path with none at it is a mistake to name.
    server.seedFolder(DESIGN.id, "hollow")
    expect(await call(T.list, { location: "team:Design/hollow/" })).toMatchObject({
      ok: true,
      folder: "hollow/",
      items: [],
    })
    expect(await call(T.list, { location: "team:Design/nowhere/" })).toMatchObject({
      ok: false,
      code: "not_found",
    })
    const agents = await call(T.list, { location: "team:ws_design/reports/", view: "agent" })
    expect(
      (agents.items as { path: string; uploadedBy: string }[]).map((item) => item.path)
    ).toEqual(["reports/agent.md"])
    const doomed = server.seed(DESIGN.id, "gone.txt", text("bye"))
    doomed.trashedAt = 5
    server.entries.get(doomed.id)!.entry.trashedAt = 5
    const trash = await call(T.list, { location: "team:ws_design", trash: true })
    expect((trash.trash as { path: string }[]).map((item) => item.path)).toEqual(["gone.txt"])
  })

  it("reads text, marks a long file truncated and refuses binary data", async () => {
    const { server, call } = setup()
    server.seed(DESIGN.id, "notes.md", text("héllo"), "text/markdown")
    expect(await call(T.read, { location: "team:design/notes.md" })).toMatchObject({
      ok: true,
      path: "notes.md",
      text: "héllo",
      truncated: false,
    })
    const long = "é".repeat(TEAM_FILES_READ_MAX_BYTES)
    server.seed(DESIGN.id, "long.txt", text(long))
    const read = await call(T.read, { location: "team:Design/long.txt" })
    expect(read).toMatchObject({ ok: true, truncated: true })
    // The cut falls inside a two-byte character, which is held back.
    expect((read.text as string).length).toBe(TEAM_FILES_READ_MAX_BYTES / 2)
    server.seed(DESIGN.id, "photo.png", new Uint8Array([137, 80]), "image/png")
    expect(await call(T.read, { location: "team:Design/photo.png" })).toMatchObject({
      ok: false,
      code: "binary_file",
    })
    server.seed(DESIGN.id, "blob.txt", new Uint8Array([104, 0, 105]))
    expect(await call(T.read, { location: "team:Design/blob.txt" })).toMatchObject({
      ok: false,
      code: "binary_file",
    })
  })

  it("lists versions and reads an older one by id", async () => {
    const { server, call } = setup()
    server.seed(DESIGN.id, "plan.md", text("one"))
    server.seed(DESIGN.id, "plan.md", text("two"))
    const versions = await call(T.versions, { location: "team:Design/plan.md" })
    const listed = versions.versions as { id: string; current: boolean; heldByRuns: number }[]
    expect(listed.map((version) => version.current)).toEqual([true, false])
    expect(
      await call(T.read, { location: "team:Design/plan.md", version_id: listed[1]!.id })
    ).toMatchObject({
      text: "one",
    })
    expect(
      await call(T.read, { location: "team:Design/plan.md", version_id: "tfv_nope" })
    ).toMatchObject({
      ok: false,
      code: "not_found",
    })
  })

  it("names what is wrong with a location, a workspace or a missing file", async () => {
    const { call } = setup()
    expect(await call(T.read, { location: "Design/plan.md" })).toMatchObject({
      code: "bad_location",
    })
    expect(await call(T.read, { location: "team:Nope/plan.md" })).toMatchObject({
      code: "workspace_unknown",
    })
    expect(await call(T.read, { location: "team:Design/none.md" })).toMatchObject({
      code: "not_found",
    })
    expect(await call("team_files_purge", {})).toMatchObject({ code: "unknown_tool" })
  })

  it("asks a person without a collaboration session to sign in", async () => {
    const { call } = setup({ signedOut: true })
    expect(await call(T.list, {})).toMatchObject({ ok: false, code: "signed_out" })
  })
})

describe("downloading into the run", () => {
  it("writes the version verified into the working directory", async () => {
    const { server, run, call } = setup()
    server.seed(DESIGN.id, "data/input.csv", text("1,2\n"), "text/csv")
    expect(await call(T.download, { location: "team:Design/data/input.csv" })).toMatchObject({
      ok: true,
      path: "input.csv",
      from: "data/input.csv",
      byteLength: 4,
    })
    expect(run.files.get("input.csv")).toEqual(text("1,2\n"))
    expect(
      await call(T.download, { location: "team:Design/data/input.csv", to: "in/a.csv" })
    ).toMatchObject({ ok: true, path: "in/a.csv" })
    expect(run.files.get("in/a.csv")).toEqual(text("1,2\n"))
  })

  it("keeps an existing file unless overwrite is set", async () => {
    const { server, run, call } = setup()
    server.seed(DESIGN.id, "a.txt", text("new"))
    run.files.set("a.txt", text("mine"))
    expect(await call(T.download, { location: "team:Design/a.txt" })).toMatchObject({
      ok: false,
      code: "exists",
    })
    expect(run.files.get("a.txt")).toEqual(text("mine"))
    expect(
      await call(T.download, { location: "team:Design/a.txt", overwrite: true })
    ).toMatchObject({
      ok: true,
    })
    expect(run.files.get("a.txt")).toEqual(text("new"))
    expect(run.temps.size).toBe(0)
  })

  it("refuses a path outside the working directory, and a run without one", async () => {
    const { server, call } = setup()
    server.seed(DESIGN.id, "a.txt", text("x"))
    for (const to of ["../a.txt", "/etc/a.txt", "C:/a.txt", "in/../../a.txt"]) {
      expect(await call(T.download, { location: "team:Design/a.txt", to })).toMatchObject({
        code: "bad_path",
      })
    }
    const nowhere = setup({ root: undefined })
    nowhere.server.seed(DESIGN.id, "a.txt", text("x"))
    expect(await nowhere.call(T.download, { location: "team:Design/a.txt" })).toMatchObject({
      code: "no_working_directory",
    })
  })
})

describe("writing team files", () => {
  it("uploads a new file as the agent, then a new version, and leaves an identical one alone", async () => {
    const { server, run, call } = setup()
    run.files.set("out/report.csv", text("v1"))
    const first = await call(T.upload, {
      from: "out/report.csv",
      location: "team:ws_design/reports/",
    })
    expect(first).toMatchObject({
      ok: true,
      path: "reports/report.csv",
      location: "team:ws_design/reports/report.csv",
      newFile: true,
    })
    const stored = [...server.versions.values()].find((version) => version.id === first.versionId)!
    expect(stored).toMatchObject({
      uploadMethod: "agent",
      sourceSessionId: "sess_1",
      sourceRunId: "run_1",
    })
    run.files.set("out/report.csv", text("v2"))
    const second = await call(T.upload, {
      from: "out/report.csv",
      location: "team:ws_design/reports/report.csv",
    })
    expect(second).toMatchObject({ ok: true, newFile: false })
    expect(second.versionId).not.toBe(first.versionId)
    expect(
      await call(T.upload, {
        from: "out/report.csv",
        location: "team:ws_design/reports/report.csv",
      })
    ).toMatchObject({ ok: true, unchanged: true, versionId: second.versionId })
  })

  it("refuses an existing path in create mode, a missing source and a workspace by name", async () => {
    const { server, run, call } = setup()
    server.seed(DESIGN.id, "taken.txt", text("x"))
    run.files.set("a.txt", text("a"))
    expect(
      await call(T.upload, { from: "a.txt", location: "team:ws_design/taken.txt", mode: "create" })
    ).toMatchObject({ ok: false, code: "exists" })
    expect(
      await call(T.upload, { from: "none.txt", location: "team:ws_design/x.txt" })
    ).toMatchObject({
      code: "source_missing",
    })
    run.files.set("dir/inner.txt", text("i"))
    expect(await call(T.upload, { from: "dir", location: "team:ws_design/x.txt" })).toMatchObject({
      code: "source_folder",
    })
    expect(await call(T.upload, { from: "a.txt", location: "team:Design/a.txt" })).toMatchObject({
      ok: false,
      code: "workspace_by_id",
      error: expect.stringContaining("team:ws_design/a.txt"),
    })
  })

  it("moves a file into a folder and renames a folder, within one workspace", async () => {
    const { server, call } = setup()
    server.seed(DESIGN.id, "draft.md", text("d"))
    server.seed(DESIGN.id, "old/a.md", text("a"))
    expect(
      await call(T.move, { from: "team:ws_design/draft.md", to: "team:ws_design/docs/" })
    ).toMatchObject({ ok: true, kind: "file", path: "docs/draft.md" })
    expect(
      await call(T.move, { from: "team:ws_design/old/", to: "team:ws_design/archive" })
    ).toMatchObject({ ok: true, kind: "folder", path: "archive/", files: 1 })
    expect(
      await call(T.move, { from: "team:ws_design/docs/draft.md", to: "team:ws_ops/draft.md" })
    ).toMatchObject({ ok: false, code: "other_workspace" })
  })

  it("moves a file or a folder to the Trash, and says when nothing is there", async () => {
    const { server, call } = setup()
    server.seed(DESIGN.id, "a.txt", text("a"))
    server.seed(DESIGN.id, "folder/b.txt", text("b"))
    expect(await call(T.trash, { location: "team:ws_design/a.txt" })).toMatchObject({
      ok: true,
      kind: "file",
    })
    expect(await call(T.trash, { location: "team:ws_design/folder/" })).toMatchObject({
      ok: true,
      kind: "folder",
      files: 1,
    })
    // A folder with no files in it is there too, until it has been trashed.
    server.seedFolder(DESIGN.id, "hollow")
    expect(await call(T.trash, { location: "team:ws_design/hollow/" })).toMatchObject({
      ok: true,
      kind: "folder",
      path: "hollow/",
      files: 0,
    })
    expect(server.liveFolder(DESIGN.id, "hollow")).toBeNull()
    for (const gone of ["hollow", "none"]) {
      expect(await call(T.trash, { location: `team:ws_design/${gone}/` })).toMatchObject({
        ok: false,
        code: "not_found",
      })
    }
  })

  it("says why the server refused, in words the agent can act on", async () => {
    const { server, run, call } = setup()
    run.files.set("a.txt", text("a"))
    server.failNext(1, 403, /\/lookup/)
    expect(await call(T.upload, { from: "a.txt", location: "team:ws_design/a.txt" })).toMatchObject(
      {
        ok: false,
        error: expect.stringContaining("does not allow"),
      }
    )
    server.seed(DESIGN.id, "a.txt", text("a"))
    server.failNext(1, 409, /\/trash$/, { error: "conflict", reason: "workspace_archived" })
    expect(await call(T.trash, { location: "team:ws_design/a.txt" })).toMatchObject({
      ok: false,
      code: "workspace_archived",
      error: expect.stringContaining("archived"),
    })
  })
})
