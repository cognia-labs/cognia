/**
 * @jest-environment node
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { TeamFilesClient, tokenTransport } from "@/lib/team-files/client"
import { TeamFileIntegrityError } from "@/lib/team-files/download"
import { TeamFilesError } from "@/lib/team-files/errors"
import { TeamWorkspaceError } from "@/lib/team-files/location"
import { FakeTeamFilesServer } from "@/lib/team-files/testing/fake-team-files-server"

import type { TeamFilesConnection, TeamFilesConnectionResult } from "../team-files/connection"
import { teamFilesMessages } from "../team-files/messages"
import { LocalFileExistsError } from "../team-files/transfers"
import { parseArgv } from "./args"
import {
  FILES_EXIT,
  failureFor,
  filesCommand,
  parseTokenExpiry,
  type FilesCommandDeps,
} from "./files-command"

const ORG = "org_acme00000000000000000"
const DESIGN = "ws_design"
const OPS = "ws_ops"
const bytes = (text: string) => new TextEncoder().encode(text)
const text = (data: Uint8Array | null) => (data ? new TextDecoder().decode(data) : null)
const t = teamFilesMessages("en")

function capture() {
  const stdout: string[] = []
  const stderr: string[] = []
  return {
    sink: {
      write: (s: string) => {
        stdout.push(s)
      },
      error: (s: string) => {
        stderr.push(s)
      },
      json: (value: unknown) => {
        stdout.push(`${JSON.stringify(value)}\n`)
      },
    },
    out: () => stdout.join(""),
    err: () => stderr.join("\n"),
    json: () => JSON.parse(stdout.join("")) as Record<string, unknown>,
  }
}

describe("filesCommand", () => {
  let dir: string
  let home: string
  let server: FakeTeamFilesServer

  function personConnection(): TeamFilesConnection {
    const client = new TeamFilesClient({ transport: server.personTransport(), orgId: ORG })
    return {
      client,
      transfers: client,
      orgId: ORG,
      serverUrl: "https://collab.fake",
      mode: "person",
      localAccountId: "local_acct_a",
      tokenSelf: () => client.tokenSelf(),
      workspaces: async () => server.workspaces,
    }
  }

  function tokenConnection(secret: string): TeamFilesConnection {
    const client = new TeamFilesClient({
      transport: tokenTransport({
        baseUrl: "https://collab.fake",
        token: secret,
        fetchImpl: server.fetch,
      }),
      orgId: ORG,
    })
    return {
      client,
      transfers: client,
      orgId: ORG,
      serverUrl: "https://collab.fake",
      mode: "token",
      tokenSelf: () => client.tokenSelf(),
      workspaces: async () => {
        const self = await client.tokenSelf()
        return [{ id: self.token.workspaceId, name: self.workspaceName }]
      },
    }
  }

  async function run(
    argv: string[],
    extra: Partial<FilesCommandDeps> & { connection?: TeamFilesConnection } = {}
  ) {
    const cap = capture()
    const stdoutBytes: Uint8Array[] = []
    const full = ["files", ...argv]
    const connection = extra.connection ?? personConnection()
    const code = await filesCommand(parseArgv(full), {
      out: cap.sink,
      argv: full,
      env: {},
      home,
      cwd: dir,
      locale: "en",
      retryDelayMs: 0,
      isTTY: false,
      now: () => Date.UTC(2026, 10, 27),
      connect: async (): Promise<TeamFilesConnectionResult> => ({ ok: true, connection }),
      writeStdout: async (data) => {
        stdoutBytes.push(data)
      },
      ...extra,
    })
    return { code, ...cap, stdoutBytes }
  }

  const local = (name: string, content: string) => {
    const file = path.join(dir, name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content)
    return file
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "tf-cmd-"))
    home = path.join(dir, ".home")
    server = new FakeTeamFilesServer({
      orgId: ORG,
      workspaces: [
        { id: DESIGN, name: "Design" },
        { id: OPS, name: "Ops" },
      ],
      partSize: 4,
    })
  })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  describe("help and usage", () => {
    it("prints help for --help in either locale, and to stderr without a verb", async () => {
      const help = await run(["--help"])
      expect(help.code).toBe(FILES_EXIT.ok)
      expect(help.out()).toContain("team:WORKSPACE/PATH")
      const zh = await run(["help"], { locale: "zh-CN" })
      expect(zh.out()).toContain("团队文件")
      const bare = await run([])
      expect(bare.code).toBe(FILES_EXIT.usage)
      expect(bare.err()).toContain("Exit codes")
    })

    it("refuses an unknown verb and a non-location argument", async () => {
      expect((await run(["sync"])).code).toBe(FILES_EXIT.usage)
      const notLocation = await run(["stat", "Design/a.txt"])
      expect(notLocation.code).toBe(FILES_EXIT.usage)
      expect(notLocation.err()).toContain("is not a team-files location")
    })

    it("refuses a line it would only half carry out, before it connects", async () => {
      server.seed(DESIGN, "a.txt", bytes("a"))
      server.seed(DESIGN, "b.txt", bytes("b"))
      const connect = jest.fn(async (): Promise<TeamFilesConnectionResult> => ({
        ok: true,
        connection: personConnection(),
      }))
      const refused = [
        ["rm", "team:Design/a.txt", "team:Design/b.txt"],
        ["restore", "team:Design/a.txt", "--id"],
        ["restore", "team:Design/a.txt", "--to"],
        ["restore", "team:Design/a.txt", "--id", ""],
        ["rm", "team:Design/a.txt", "--recursively"],
        ["stat", "team:Design/a.txt", "--recursive"],
      ]
      for (const line of refused) {
        const result = await run(line, { connect })
        expect([line, result.code]).toEqual([line, FILES_EXIT.usage])
        expect(result.err()).not.toBe("")
      }
      expect(connect).not.toHaveBeenCalled()
      expect(server.live(DESIGN, "a.txt")).not.toBeNull()
      expect(server.live(DESIGN, "b.txt")).not.toBeNull()
    })

    it("explains a missing server and a missing sign-in with their own exit codes", async () => {
      const noServer = await run(["ls"], {
        connect: async () => ({ ok: false, problem: { kind: "no-server" } }),
      })
      expect(noServer.code).toBe(FILES_EXIT.usage)
      expect(noServer.err()).toContain("COGNIA_COLLAB_URL")
      const signedOut = await run(["ls"], {
        connect: async () => ({
          ok: false,
          problem: { kind: "not-signed-in", localAccountId: "acct" },
        }),
      })
      expect(signedOut.code).toBe(FILES_EXIT.unauthorized)
      expect(signedOut.err()).toContain("cognia-agent logto login --account acct")
    })

    it("writes a failure as JSON on stderr under --json", async () => {
      const result = await run(["stat", "team:Design/missing.txt", "--json"])
      expect(result.code).toBe(FILES_EXIT.notFound)
      expect(JSON.parse(result.err())).toMatchObject({
        ok: false,
        exitCode: FILES_EXIT.notFound,
        cause: "refused",
      })
    })
  })

  describe("ls and stat", () => {
    beforeEach(() => {
      server.seed(DESIGN, "readme.md", bytes("hi"))
      server.seed(DESIGN, "Docs/a.txt", bytes("aaa"))
      server.seed(DESIGN, "Docs/deep/b.txt", bytes("b"))
    })

    it("lists the workspaces without a location", async () => {
      const result = await run(["ls"])
      expect(result.out()).toContain("team:Design  (ws_design)")
      expect((await run(["ls", "--json"])).json()).toEqual({ workspaces: server.workspaces })
    })

    it("shows an access token's workspace and what it may do", async () => {
      const token = server.issueToken(OPS, "read", "ci")
      const result = await run(["ls"], { connection: tokenConnection(token.secret) })
      expect(result.out()).toContain("team:Ops  (ws_ops)")
      expect(result.out()).toContain('access token "ci": read')
    })

    it("lists one level, everything with --recursive, and a single file", async () => {
      const root = await run(["ls", "team:Design"])
      expect(root.out()).toMatch(/Docs\/\n/)
      expect(root.out()).toMatch(/readme\.md\n/)
      const deep = await run(["ls", "team:design/docs/", "--recursive"])
      expect(deep.out()).toContain("a.txt")
      expect(deep.out()).toContain("deep/b.txt")
      const one = await run(["ls", "team:Design/readme.md", "--json"])
      expect(one.json()).toMatchObject({ items: [{ kind: "file", path: "readme.md" }] })
      const missing = await run(["ls", "team:Design/nope"])
      expect(missing.code).toBe(FILES_EXIT.notFound)
    })

    it("refuses an unknown view and an unknown or ambiguous workspace", async () => {
      expect((await run(["ls", "team:Design", "--view", "starred"])).code).toBe(FILES_EXIT.usage)
      const unknown = await run(["ls", "team:Marketing"])
      expect(unknown.code).toBe(FILES_EXIT.notFound)
      expect(unknown.err()).toContain("Design (ws_design)")
      server.workspaces.push({ id: "ws_design_2", name: "design" })
      expect((await run(["ls", "team:Design"])).code).toBe(FILES_EXIT.usage)
    })

    it("describes a file and a folder", async () => {
      const file = await run(["stat", "team:Design/Docs/a.txt"])
      expect(file.out()).toContain("3 bytes")
      expect(file.out()).toContain("sha256:")
      const folder = await run(["stat", "team:Design/docs", "--json"])
      expect(folder.json()).toMatchObject({ kind: "folder", path: "docs" })
    })
  })

  describe("upload", () => {
    it("uploads a file, then reports it unchanged", async () => {
      local("notes.txt", "hello")
      const first = await run(["upload", "notes.txt", "team:Design/Docs/"])
      expect(first.code).toBe(FILES_EXIT.ok)
      expect(first.out()).toContain("uploaded   team:Design/Docs/notes.txt (5 B)")
      expect(text(server.read(DESIGN, "Docs/notes.txt"))).toBe("hello")
      const again = await run(["upload", "notes.txt", "team:Design/Docs/notes.txt", "--json"])
      expect(again.json()).toMatchObject({
        ok: true,
        results: [{ status: "unchanged", location: "team:Design/Docs/notes.txt" }],
        summary: { unchanged: 1 },
      })
    })

    it("does not let --force swallow the next argument", async () => {
      server.seed(DESIGN, "a.txt", bytes("old"))
      local("a.txt", "new")
      const result = await run(["upload", "--force", "a.txt", "team:Design/a.txt"])
      expect(result.code).toBe(FILES_EXIT.ok)
      expect(text(server.read(DESIGN, "a.txt"))).toBe("new")
    })

    it("uploads a directory as a folder and summarizes", async () => {
      local("site/index.html", "<p>")
      local("site/css/app.css", "body")
      const result = await run(["upload", "site", "team:Design/web/"])
      expect(result.code).toBe(FILES_EXIT.ok)
      expect(result.out()).toContain("2 uploaded, 0 unchanged, 0 skipped, 0 failed")
      expect(text(server.read(DESIGN, "web/site/css/app.css"))).toBe("body")
    })

    it("skips existing paths with --if-absent and refuses it together with --force", async () => {
      server.seed(DESIGN, "a.txt", bytes("server"))
      local("a.txt", "local")
      const skipped = await run(["upload", "a.txt", "team:Design/", "--if-absent"])
      expect(skipped.out()).toContain("skipped    team:Design/a.txt (already exists)")
      expect(text(server.read(DESIGN, "a.txt"))).toBe("server")
      expect((await run(["upload", "a.txt", "team:Design/", "--if-absent", "--force"])).code).toBe(
        FILES_EXIT.usage
      )
    })

    it("refuses a read token with the not-allowed exit code", async () => {
      const token = server.issueToken(DESIGN, "read")
      local("a.txt", "x")
      const result = await run(["upload", "a.txt", "team:Design/"], {
        connection: tokenConnection(token.secret),
      })
      expect(result.code).toBe(FILES_EXIT.forbidden)
      expect(result.out()).toContain("this access token may only read")
    })

    it("stops a batch at quota and says how many were not attempted", async () => {
      local("d/1.txt", "1")
      local("d/2.txt", "2")
      local("d/3.txt", "3")
      server.failNext(1, 403, /POST .*\/uploads$/)
      const result = await run(["upload", "d", "team:Design/", "--json"])
      // An injected 403 without a reason is "forbidden", which also stops the batch.
      expect(result.code).toBe(FILES_EXIT.forbidden)
      expect(result.json()).toMatchObject({ ok: false, summary: { failed: 1, notAttempted: 2 } })
    })

    it("refuses missing sources, team sources and --type for several files", async () => {
      expect((await run(["upload", "gone.txt", "team:Design/"])).code).toBe(FILES_EXIT.usage)
      expect((await run(["upload", "team:Ops/a", "team:Design/"])).code).toBe(FILES_EXIT.usage)
      local("a.txt", "a")
      local("b.txt", "b")
      expect(
        (await run(["upload", "a.txt", "b.txt", "team:Design/", "--type", "text/x"])).code
      ).toBe(FILES_EXIT.usage)
      expect((await run(["upload", "a.txt"])).code).toBe(FILES_EXIT.usage)
    })
  })

  describe("download and cat", () => {
    it("downloads a file into the working directory, then into -o, verified", async () => {
      server.seed(DESIGN, "Docs/a.txt", bytes("hello"))
      const result = await run(["download", "team:Design/Docs/a.txt"])
      expect(result.code).toBe(FILES_EXIT.ok)
      expect(fs.readFileSync(path.join(dir, "a.txt"), "utf8")).toBe("hello")
      fs.mkdirSync(path.join(dir, "out"))
      await run(["download", "team:Design/Docs/a.txt", "-o", "out"])
      expect(fs.readFileSync(path.join(dir, "out", "a.txt"), "utf8")).toBe("hello")
      await run(["download", "team:Design/Docs/a.txt", "-o", "renamed.txt"])
      expect(fs.readFileSync(path.join(dir, "renamed.txt"), "utf8")).toBe("hello")
    })

    it("refuses to replace a different local file without --force", async () => {
      server.seed(DESIGN, "a.txt", bytes("server"))
      local("a.txt", "mine")
      const refused = await run(["download", "team:Design/a.txt"])
      expect(refused.code).toBe(FILES_EXIT.conflict)
      expect(refused.err()).toContain("--force")
      expect((await run(["download", "team:Design/a.txt", "--force"])).code).toBe(FILES_EXIT.ok)
      expect(fs.readFileSync(path.join(dir, "a.txt"), "utf8")).toBe("server")
    })

    it("downloads an older version by id, and refuses one that is not there", async () => {
      server.seed(DESIGN, "a.txt", bytes("v1"))
      const v1 = server.live(DESIGN, "a.txt")!.currentVersion.id
      server.seed(DESIGN, "a.txt", bytes("v2"))
      await run(["download", "team:Design/a.txt", "--version-id", v1, "-o", "old.txt"])
      expect(fs.readFileSync(path.join(dir, "old.txt"), "utf8")).toBe("v1")
      expect((await run(["download", "team:Design/a.txt", "--version-id", "tfv_nope"])).code).toBe(
        FILES_EXIT.notFound
      )
    })

    it("downloads a folder, keeping its structure", async () => {
      server.seed(DESIGN, "Docs/a.txt", bytes("a"))
      server.seed(DESIGN, "Docs/deep/b.txt", bytes("b"))
      const result = await run(["download", "team:Design/Docs", "--json"])
      expect(result.json()).toMatchObject({ ok: true, summary: { downloaded: 2 } })
      expect(fs.readFileSync(path.join(dir, "Docs", "deep", "b.txt"), "utf8")).toBe("b")
      expect((await run(["download", "team:Design/Nothing"])).code).toBe(FILES_EXIT.notFound)
    })

    it("writes a file's bytes to standard output", async () => {
      server.seed(DESIGN, "a.txt", bytes("raw bytes"))
      const result = await run(["cat", "team:Design/a.txt"])
      expect(result.code).toBe(FILES_EXIT.ok)
      expect(Buffer.concat(result.stdoutBytes).toString()).toBe("raw bytes")
      expect((await run(["cat", "team:Design/"])).code).toBe(FILES_EXIT.usage)
    })
  })

  describe("mv, rm, restore and versions", () => {
    it("moves a file, into a folder, and a folder", async () => {
      server.seed(DESIGN, "a.txt", bytes("a"))
      server.seed(DESIGN, "Archive/old.txt", bytes("o"))
      const renamed = await run(["mv", "team:Design/a.txt", "team:Design/b.txt"])
      expect(renamed.out()).toContain("moved team:Design/a.txt -> team:Design/b.txt")
      await run(["mv", "team:Design/b.txt", "team:Design/archive"])
      expect(server.live(DESIGN, "archive/b.txt")).not.toBeNull()
      const folder = await run(["mv", "team:Design/Archive", "team:Design/Old"])
      expect(folder.out()).toContain("(2 files)")
      expect(server.live(DESIGN, "Old/old.txt")).not.toBeNull()
      expect((await run(["mv", "team:Design/Old", "team:Ops/Old"])).code).toBe(FILES_EXIT.usage)
      expect((await run(["mv", "team:Design/none", "team:Design/x"])).code).toBe(
        FILES_EXIT.notFound
      )
    })

    it("moves a file to the trash, a folder only with --recursive, and restores the newest copy", async () => {
      server.seed(DESIGN, "a.txt", bytes("first"))
      await run(["rm", "team:Design/a.txt"])
      server.seed(DESIGN, "a.txt", bytes("second"))
      const trashed = await run(["rm", "team:Design/a.txt"])
      expect(trashed.out()).toContain("cognia-agent files restore team:Design/a.txt")
      expect(server.live(DESIGN, "a.txt")).toBeNull()

      const restored = await run(["restore", "team:Design/a.txt"])
      expect(restored.code).toBe(FILES_EXIT.ok)
      expect(text(server.read(DESIGN, "a.txt"))).toBe("second")
      expect(restored.out()).toContain("1 older trashed copies remain")
      const elsewhere = await run(["restore", "team:Design/a.txt", "--to", "copy.txt"])
      expect(elsewhere.code).toBe(FILES_EXIT.ok)
      expect(text(server.read(DESIGN, "copy.txt"))).toBe("first")
      expect((await run(["restore", "team:Design/a.txt"])).code).toBe(FILES_EXIT.notFound)

      // What it restores is the copy it read, not one a teammate changed since.
      const copy = server.live(DESIGN, "copy.txt")!
      await run(["rm", "team:Design/copy.txt"])
      server.beforeNext(/\/restore$/, () => {
        server.entries.get(copy.id)!.entry.revision += 1
      })
      expect((await run(["restore", "team:Design/copy.txt"])).code).toBe(FILES_EXIT.conflict)
      expect(server.live(DESIGN, "copy.txt")).toBeNull()

      server.seed(DESIGN, "Docs/x.txt", bytes("x"))
      expect((await run(["rm", "team:Design/Docs"])).code).toBe(FILES_EXIT.usage)
      const folder = await run(["rm", "team:Design/Docs", "--recursive"])
      expect(folder.out()).toContain("moved 1 files under team:Design/Docs to the trash")
      expect((await run(["rm", "team:Design/", "--recursive"])).code).toBe(FILES_EXIT.usage)
      expect((await run(["rm", "team:Design/none"])).code).toBe(FILES_EXIT.notFound)
    })

    it("treats a folder with nothing in it as the folder it is", async () => {
      server.seedFolder(DESIGN, "Empty")
      expect((await run(["stat", "team:Design/empty"])).code).toBe(FILES_EXIT.ok)
      const listed = await run(["ls", "team:Design/Empty"])
      expect(listed.code).toBe(FILES_EXIT.ok)
      expect(listed.out()).toContain("team:Design/Empty has no files.")
      expect((await run(["ls", "team:Design/Empty/", "--json"])).json()).toMatchObject({
        prefix: "Empty",
        items: [],
      })
      server.seed(DESIGN, "a.txt", bytes("a"))
      await run(["mv", "team:Design/a.txt", "team:Design/Empty"])
      expect(server.live(DESIGN, "Empty/a.txt")).not.toBeNull()

      server.seedFolder(DESIGN, "Bare")
      expect((await run(["rm", "team:Design/Bare"])).code).toBe(FILES_EXIT.usage)
      const gone = await run(["rm", "team:Design/Bare", "--recursive", "--json"])
      expect(gone.code).toBe(FILES_EXIT.ok)
      expect(JSON.parse(gone.out())).toMatchObject({ kind: "folder", path: "Bare", trashed: 0 })
      expect((await run(["rm", "team:Design/Bare", "--recursive"])).code).toBe(FILES_EXIT.notFound)
    })

    it("lists versions with the current one marked", async () => {
      server.seed(DESIGN, "a.txt", bytes("v1"))
      server.seed(DESIGN, "a.txt", bytes("v2!"))
      const result = await run(["versions", "team:Design/a.txt"])
      const lines = result.out().trim().split("\n")
      expect(lines[0]).toBe("team:Design/a.txt")
      expect(lines[1].startsWith("* ")).toBe(true)
      expect(lines[2].startsWith("  ")).toBe(true)
    })
  })

  describe("token", () => {
    it("issues a token and shows the secret once, or saves it 0600", async () => {
      const shown = await run([
        "token",
        "issue",
        "team:Design",
        "--name",
        "ci",
        "--scope",
        "read-write",
      ])
      expect(shown.code).toBe(FILES_EXIT.ok)
      expect(shown.out()).toMatch(/secret, shown once: cgtf_/)
      expect(shown.out()).toContain("COGNIA_COLLAB_ORG_ID=org_acme00000000000000000")

      const saved = await run([
        "token",
        "issue",
        "team:Design",
        "--name",
        "ci2",
        "--expires",
        "30d",
        "--output",
        "ci.token",
        "--json",
      ])
      const body = saved.json()
      expect(body).not.toHaveProperty("secret")
      const file = path.join(dir, "ci.token")
      expect(fs.readFileSync(file, "utf8")).toMatch(/^cgtf_/)
      if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600)
      expect(
        (await run(["token", "issue", "team:Design", "--name", "x", "--output", "ci.token"])).code
      ).toBe(FILES_EXIT.conflict)
    })

    it("lists and revokes tokens", async () => {
      const token = server.issueToken(DESIGN, "read", "ci")
      const list = await run(["token", "list", "team:Design"])
      expect(list.out()).toContain(`${token.token.id}  ci  read`)
      const revoked = await run(["token", "revoke", "team:Design", token.token.id])
      expect(revoked.out()).toContain(`revoked access token "ci"`)
      expect(server.tokens.get(token.token.id)?.token.revokedAt).not.toBeNull()
    })

    it("refuses bad flags and token-mode management", async () => {
      expect((await run(["token", "issue", "team:Design"])).code).toBe(FILES_EXIT.usage)
      expect(
        (await run(["token", "issue", "team:Design", "--name", "x", "--scope", "admin"])).code
      ).toBe(FILES_EXIT.usage)
      expect(
        (await run(["token", "issue", "team:Design", "--name", "x", "--expires", "2y"])).code
      ).toBe(FILES_EXIT.usage)
      expect((await run(["token", "rotate", "team:Design"])).code).toBe(FILES_EXIT.usage)
      const token = server.issueToken(DESIGN, "read_write")
      const fromToken = await run(["token", "list", "team:Design"], {
        connection: tokenConnection(token.secret),
      })
      expect(fromToken.code).toBe(FILES_EXIT.forbidden)
    })
  })

  describe("host", () => {
    it("hands a library action to the API plane, keeping its own flags", async () => {
      const dispatchHost = jest.fn(async () => 0)
      const full = ["files", "host", "library-list", "--limit", "5"]
      const code = await filesCommand(parseArgv(full), {
        out: capture().sink,
        argv: full,
        env: {},
        home,
        locale: "en",
        dispatchHost,
      })
      expect(code).toBe(0)
      expect(dispatchHost).toHaveBeenCalledWith(
        expect.objectContaining({ command: "files", subcommand: "library-list", positionals: [] }),
        { command: "files_library_list" },
        expect.objectContaining({ argv: full })
      )
    })

    it("lists the actions, and refuses an unknown one", async () => {
      const list = capture()
      expect(
        await filesCommand(parseArgv(["files", "host", "--help"]), {
          out: list.sink,
          argv: ["files", "host", "--help"],
          env: {},
          home,
          locale: "en",
        })
      ).toBe(0)
      expect(list.out()).toContain("library-upload-init")
      const unknown = capture()
      expect(
        await filesCommand(parseArgv(["files", "host", "nope"]), {
          out: unknown.sink,
          argv: ["files", "host", "nope"],
          env: {},
          home,
          locale: "en",
        })
      ).toBe(FILES_EXIT.usage)
    })
  })
})

describe("failureFor", () => {
  const err = (kind: TeamFilesError["kind"], extra: Partial<TeamFilesError> = {}) =>
    new TeamFilesError("x", { status: 400, kind, ...extra })

  it.each([
    ["unauthorized", err("unauthorized"), FILES_EXIT.unauthorized],
    ["forbidden", err("forbidden"), FILES_EXIT.forbidden],
    ["disabled", err("disabled"), FILES_EXIT.forbidden],
    ["feature_unavailable", err("feature_unavailable"), FILES_EXIT.forbidden],
    ["quota", err("quota"), FILES_EXIT.quota],
    ["too_large", err("too_large", { maxBytes: 1024 }), FILES_EXIT.quota],
    ["conflict", err("conflict", { reason: "version_mismatch" }), FILES_EXIT.conflict],
    ["not_found", err("not_found"), FILES_EXIT.notFound],
    ["rate_limited", err("rate_limited"), FILES_EXIT.failure],
    ["unavailable", err("unavailable"), FILES_EXIT.failure],
    ["an unknown workspace", new TeamWorkspaceError("unknown", "x", []), FILES_EXIT.notFound],
    ["an ambiguous workspace", new TeamWorkspaceError("ambiguous", "x", []), FILES_EXIT.usage],
    ["a local file in the way", new LocalFileExistsError("/a", false), FILES_EXIT.conflict],
    ["bytes that do not match", new TeamFileIntegrityError("a", "b"), FILES_EXIT.failure],
    ["anything else", new Error("disk full"), FILES_EXIT.failure],
  ])("maps %s to its exit code", (_label, error, exitCode) => {
    expect(failureFor(t, error).exitCode).toBe(exitCode)
  })

  it("says what to do about a conflict and a dead credential", () => {
    const conflict = failureFor(t, err("conflict", { reason: "version_mismatch" })).failure
    expect(conflict.fix).toEqual([t("fix.conflictRerun"), t("fix.conflictForce")])
    expect(failureFor(t, err("unauthorized"), "token").failure.fix).toEqual([t("fix.token")])
    expect(failureFor(t, err("forbidden", { reason: "token_scope" })).failure.fix).toEqual([
      t("fix.tokenScope"),
    ])
    expect(failureFor(t, err("too_large", { maxBytes: 2048 })).failure.error).toContain("2.0 KB")
  })
})

describe("parseTokenExpiry", () => {
  const now = Date.UTC(2026, 0, 1)
  it("reads durations and dates", () => {
    expect(parseTokenExpiry("30d", now)).toBe(now + 30 * 86_400_000)
    expect(parseTokenExpiry("12h", now)).toBe(now + 12 * 3_600_000)
    expect(parseTokenExpiry("2026-03-01", now)).toBe(Date.UTC(2026, 2, 1))
    expect(parseTokenExpiry("0d", now)).toBeNull()
    expect(parseTokenExpiry("soon", now)).toBeNull()
  })
})
