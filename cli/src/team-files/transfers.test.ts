/**
 * @jest-environment node
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { TeamFilesClient } from "@/lib/team-files/client"
import { TeamFilesError } from "@/lib/team-files/errors"
import { FakeTeamFilesServer } from "@/lib/team-files/testing/fake-team-files-server"

import { partialDownloadPath } from "./local-files"
import { UploadResumeStore } from "./resume-store"
import {
  downloadOne,
  LocalFileExistsError,
  planDownloadTree,
  planUpload,
  stopsTheBatch,
  teamFolderExists,
  uploadOne,
  type UploadContext,
  type UploadMode,
} from "./transfers"

const ORG = "org_acme00000000000000000"
const WS = "ws_design"
const bytes = (text: string) => new TextEncoder().encode(text)
const text = (data: Uint8Array | null) => (data ? new TextDecoder().decode(data) : null)

describe("transfers", () => {
  let dir: string
  let server: FakeTeamFilesServer
  let client: TeamFilesClient
  let store: UploadResumeStore
  const connection = () => ({
    client,
    transfers: client,
    orgId: ORG,
    serverUrl: "https://collab.fake",
  })
  const ctx = (
    mode: UploadMode = "default",
    extra: Partial<UploadContext> = {}
  ): UploadContext => ({
    connection: connection(),
    workspaceId: WS,
    store,
    mode,
    now: () => 1,
    retryDelayMs: 0,
    ...extra,
  })
  const local = (name: string, content: string) => {
    const file = path.join(dir, name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content)
    return file
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "tf-transfers-"))
    server = new FakeTeamFilesServer({
      orgId: ORG,
      workspaces: [{ id: WS, name: "Design" }],
      partSize: 4,
    })
    client = new TeamFilesClient({ transport: server.personTransport(), orgId: ORG })
    store = new UploadResumeStore(path.join(dir, ".resume"))
  })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  describe("planUpload", () => {
    it("writes one file to the named path, or into it when it is a folder", async () => {
      const a = local("a.txt", "a")
      const plan = (dest: { path: string; folder: boolean }) =>
        planUpload({
          client,
          workspaceId: WS,
          sources: [{ absolute: a, isDirectory: false }],
          dest,
        })
      expect((await plan({ path: "Docs/renamed.txt", folder: false })).items).toEqual([
        { localPath: a, target: "Docs/renamed.txt" },
      ])
      expect((await plan({ path: "Docs", folder: true })).items[0].target).toBe("Docs/a.txt")
      server.seed(WS, "Reports/old.txt", bytes("x"))
      expect((await plan({ path: "reports", folder: false })).items[0].target).toBe("reports/a.txt")
      // An existing file keeps the case it was first given.
      expect((await plan({ path: "REPORTS/OLD.TXT", folder: false })).items[0].target).toBe(
        "Reports/old.txt"
      )
    })

    it("uploads a directory as a folder of its own name, skipping links", async () => {
      local("site/index.html", "i")
      local("site/css/app.css", "c")
      const b = local("b.txt", "b")
      if (process.platform !== "win32") {
        fs.symlinkSync(path.join(dir, "b.txt"), path.join(dir, "site", "link"))
      }
      const plan = await planUpload({
        client,
        workspaceId: WS,
        sources: [
          { absolute: path.join(dir, "site"), isDirectory: true },
          { absolute: b, isDirectory: false },
        ],
        dest: { path: "", folder: true },
      })
      expect(plan.items.map((item) => item.target)).toEqual([
        "site/css/app.css",
        "site/index.html",
        "b.txt",
      ])
      if (process.platform !== "win32") expect(plan.skipped).toHaveLength(1)
    })

    it("reports a local name the server would refuse instead of uploading it", async () => {
      const bad = local("bad\u0007name.txt", "x")
      const plan = await planUpload({
        client,
        workspaceId: WS,
        sources: [
          { absolute: bad, isDirectory: false },
          { absolute: local("ok.txt", "o"), isDirectory: false },
        ],
        dest: { path: "in", folder: true },
      })
      expect(plan.items.map((item) => item.target)).toEqual(["in/ok.txt"])
      expect(plan.invalid[0]).toMatchObject({ localPath: bad })
    })
  })

  describe("uploadOne", () => {
    it("creates a file, then adds a version on top of it, and skips identical content", async () => {
      const file = local("a.txt", "hello")
      const first = await uploadOne({ localPath: file, target: "a.txt" }, ctx())
      expect(first).toMatchObject({ status: "uploaded", path: "a.txt", byteLength: 5 })
      expect(text(server.read(WS, "a.txt"))).toBe("hello")

      expect(await uploadOne({ localPath: file, target: "a.txt" }, ctx())).toMatchObject({
        status: "unchanged",
        versionId: first.versionId,
      })
      fs.writeFileSync(file, "hello again")
      const second = await uploadOne({ localPath: file, target: "A.TXT" }, ctx())
      expect(second).toMatchObject({ status: "uploaded", path: "a.txt" })
      expect(second.versionId).not.toBe(first.versionId)
      expect(server.live(WS, "a.txt")?.revision).toBe(2)
      expect(store.list()).toEqual([])
    })

    it("leaves an existing file alone with if-absent, and writes regardless with force", async () => {
      server.seed(WS, "a.txt", bytes("server"))
      const file = local("a.txt", "local")
      expect(await uploadOne({ localPath: file, target: "a.txt" }, ctx("if-absent"))).toMatchObject(
        {
          status: "skipped",
        }
      )
      expect(text(server.read(WS, "a.txt"))).toBe("server")
      expect(await uploadOne({ localPath: file, target: "a.txt" }, ctx("force"))).toMatchObject({
        status: "uploaded",
      })
      expect(text(server.read(WS, "a.txt"))).toBe("local")
    })

    it("resumes an upload that broke, sending only the missing parts", async () => {
      const file = local("big.bin", "0123456789abcdef")
      server.failNext(4, 500, /PUT .*\/parts\/3$/)
      const broken = await uploadOne({ localPath: file, target: "big.bin" }, ctx())
      expect(broken.status).toBe("failed")
      expect(broken.error).toBeInstanceOf(TeamFilesError)
      expect(store.list()).toHaveLength(1)

      const before = server.requests.length
      const resumed = await uploadOne({ localPath: file, target: "big.bin" }, ctx())
      expect(resumed).toMatchObject({ status: "uploaded", byteLength: 16 })
      expect(resumed.resumedBytes).toBeGreaterThan(0)
      const sent = server.requests.slice(before).filter((r) => r.includes("/parts/"))
      expect(sent.length).toBeLessThan(4)
      expect(text(server.read(WS, "big.bin"))).toBe("0123456789abcdef")
      expect(store.list()).toEqual([])
      expect(server.uploads.size).toBe(1)
    })

    it("fails with a conflict when the file changes meanwhile, and --force commits the bytes already sent", async () => {
      server.seed(WS, "a.txt", bytes("v1"))
      const file = local("a.txt", "mine!!")
      let raced = false
      const conflicted = await uploadOne(
        { localPath: file, target: "a.txt" },
        ctx("default", {
          onProgress: (_item, progress) => {
            if (progress.phase === "sending" && !raced) {
              raced = true
              server.seed(WS, "a.txt", bytes("theirs"))
            }
          },
        })
      )
      expect(conflicted.status).toBe("failed")
      expect(conflicted.error).toMatchObject({ kind: "conflict", reason: "version_mismatch" })
      expect(text(server.read(WS, "a.txt"))).toBe("theirs")

      const before = server.requests.length
      const forced = await uploadOne({ localPath: file, target: "a.txt" }, ctx("force"))
      expect(forced).toMatchObject({ status: "uploaded", resumedBytes: 6 })
      expect(server.requests.slice(before).some((r) => r.includes("/parts/"))).toBe(false)
      expect(text(server.read(WS, "a.txt"))).toBe("mine!!")
      expect(store.list()).toEqual([])
    })

    it("aborts an earlier unfinished upload of other content to the same path", async () => {
      const file = local("a.txt", "first content")
      server.failNext(4, 500, /\/complete$/)
      expect((await uploadOne({ localPath: file, target: "a.txt" }, ctx())).status).toBe("failed")
      const [stale] = store.list()
      fs.writeFileSync(file, "second content!")
      fs.utimesSync(file, new Date(), new Date(Date.now() + 5_000))
      expect(await uploadOne({ localPath: file, target: "a.txt" }, ctx())).toMatchObject({
        status: "uploaded",
      })
      expect(server.uploads.get(stale.uploadId)?.upload.status).toBe("aborted")
      expect(text(server.read(WS, "a.txt"))).toBe("second content!")
    })

    it("reuses a digest only for the same unchanged file", async () => {
      const file = local("a.txt", "abcd")
      const stat = fs.statSync(file)
      store.save({
        uploadId: "tfu_other",
        idempotencyKey: "k",
        serverUrl: "https://elsewhere",
        orgId: ORG,
        workspaceId: WS,
        path: "x",
        pathKey: "x",
        localPath: file,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        sha256: "0".repeat(64),
        mediaType: "text/plain",
        precondition: { kind: "mustNotExist" },
        expiresAt: Number.MAX_SAFE_INTEGER,
        createdAt: 1,
      })
      // The remembered digest is wrong, so the server refuses the upload at completion.
      const outcome = await uploadOne({ localPath: file, target: "a.txt" }, ctx())
      expect(outcome.status).toBe("failed")
      expect(outcome.error).toMatchObject({ kind: "invalid" })
    })

    it("reports a missing local file as a failure, not a throw", async () => {
      const outcome = await uploadOne({ localPath: path.join(dir, "gone"), target: "gone" }, ctx())
      expect(outcome).toMatchObject({ status: "failed" })
    })

    it("recovers an already-committed upload from the resume store even under --force (A06)", async () => {
      const localPath = local("doc.txt", "v1-local")
      // Simulate first attempt succeeded on the server, left its upload record in store,
      // and then a teammate uploaded v2 before the user retried with --force.
      const first = await uploadOne({ localPath, target: "doc.txt" }, ctx("default"))
      expect(first.status).toBe("uploaded")
      const [uploadRecord] = [...server.uploads.values()]
      store.save({
        uploadId: uploadRecord!.upload.id,
        idempotencyKey: uploadRecord!.upload.idempotencyKey,
        serverUrl: "https://collab.fake",
        orgId: ORG,
        workspaceId: WS,
        path: "doc.txt",
        pathKey: "doc.txt",
        localPath,
        size: uploadRecord!.upload.byteLength,
        mtimeMs: fs.statSync(localPath).mtimeMs,
        sha256: uploadRecord!.upload.sha256,
        mediaType: "text/plain",
        precondition: { kind: "mustNotExist" },
        expiresAt: uploadRecord!.upload.expiresAt,
        createdAt: 1,
      })
      const v2 = server.seed(WS, "doc.txt", bytes("v2-teammate"))

      const retried = await uploadOne({ localPath, target: "doc.txt" }, ctx("force"))
      expect(retried.status).toBe("uploaded")
      expect(retried.versionId).toBe(first.versionId)
      expect(server.live(WS, "doc.txt")!.currentVersion.id).toBe(v2.currentVersion.id)
      expect(new TextDecoder().decode(server.read(WS, "doc.txt")!)).toBe("v2-teammate")
    })
  })

  describe("downloads", () => {
    const dctx = (force = false) => ({
      connection: connection(),
      workspaceId: WS,
      force,
      retryDelayMs: 0,
    })

    it("downloads, finds an identical local copy unchanged, and refuses to overwrite other content", async () => {
      const entry = server.seed(WS, "Docs/a.txt", bytes("hello"))
      const dest = path.join(dir, "out", "a.txt")
      const input = { entry, version: entry.currentVersion, dest }
      expect(await downloadOne(input, dctx())).toMatchObject({
        status: "downloaded",
        byteLength: 5,
      })
      expect(fs.readFileSync(dest, "utf8")).toBe("hello")
      expect(await downloadOne(input, dctx())).toMatchObject({ status: "unchanged" })
      fs.writeFileSync(dest, "local edit")
      const refused = await downloadOne(input, dctx())
      expect(refused.status).toBe("failed")
      expect(refused.error).toBeInstanceOf(LocalFileExistsError)
      expect(await downloadOne(input, dctx(true))).toMatchObject({ status: "downloaded" })
      expect(fs.readFileSync(dest, "utf8")).toBe("hello")
    })

    it("resumes from a partial download of the same version", async () => {
      const entry = server.seed(WS, "a.txt", bytes("hello team files"))
      const dest = path.join(dir, "a.txt")
      const version = entry.currentVersion
      fs.writeFileSync(partialDownloadPath(dest), "hello ")
      fs.writeFileSync(
        `${partialDownloadPath(dest)}.json`,
        JSON.stringify({
          entryId: entry.id,
          versionId: version.id,
          byteLength: version.byteLength,
          sha256: version.sha256,
        })
      )
      expect(await downloadOne({ entry, version, dest }, dctx())).toMatchObject({
        status: "downloaded",
        resumedBytes: 6,
      })
      expect(fs.readFileSync(dest, "utf8")).toBe("hello team files")
    })

    it("refuses to write a file over a directory", async () => {
      const entry = server.seed(WS, "a.txt", bytes("x"))
      fs.mkdirSync(path.join(dir, "a.txt"))
      const outcome = await downloadOne(
        { entry, version: entry.currentVersion, dest: path.join(dir, "a.txt") },
        dctx(true)
      )
      expect(outcome.error).toMatchObject({ directory: true })
    })

    it("maps a folder's files under the destination, keeping the structure", async () => {
      server.seed(WS, "Docs/a.txt", bytes("a"))
      server.seed(WS, "Docs/deep/b.txt", bytes("b"))
      server.seed(WS, "other.txt", bytes("o"))
      const plan = await planDownloadTree({ client, workspaceId: WS, prefix: "docs", outDir: dir })
      expect(plan.items.map((item) => path.relative(dir, item.dest))).toEqual([
        "a.txt",
        path.join("deep", "b.txt"),
      ])
      const all = await planDownloadTree({ client, workspaceId: WS, prefix: "", outDir: dir })
      expect(all.items).toHaveLength(3)
    })

    it("keeps two concurrent downloads to the same path isolated without ENOENT or corruption (A08)", async () => {
      const a = server.seed(WS, "alpha.txt", bytes("alpha-data"))
      const b = server.seed(WS, "bravo.txt", bytes("bravo-data"))
      const dest = path.join(dir, "same.txt")
      const [r1, r2] = await Promise.all([
        downloadOne({ entry: a, version: a.currentVersion, dest }, dctx(false)),
        downloadOne({ entry: b, version: b.currentVersion, dest }, dctx(false)),
      ])
      const outcomes = [r1, r2]
      expect(outcomes.filter((o) => o.status === "downloaded")).toHaveLength(1)
      expect(outcomes.filter((o) => o.status === "failed")).toHaveLength(1)
      const winner = outcomes.find((o) => o.status === "downloaded")!
      const loser = outcomes.find((o) => o.status === "failed")!
      expect(loser.error).toBeInstanceOf(LocalFileExistsError)
      const expected = winner.path === "alpha.txt" ? "alpha-data" : "bravo-data"
      expect(fs.readFileSync(dest, "utf8")).toBe(expected)
    })
  })

  it("knows whether a folder exists and which failures stop a batch", async () => {
    server.seed(WS, "Docs/a.txt", bytes("a"))
    expect(await teamFolderExists(client, WS, "docs")).toBe(true)
    expect(await teamFolderExists(client, WS, "nope")).toBe(false)
    expect(await teamFolderExists(client, WS, "")).toBe(true)
    server.seedFolder(WS, "Empty")
    server.seedFolder(WS, "Docs/Drafts")
    expect(await teamFolderExists(client, WS, "empty")).toBe(true)
    expect(await teamFolderExists(client, WS, "docs/drafts")).toBe(true)
    expect(await teamFolderExists(client, WS, "docs/draft")).toBe(false)
    const err = (kind: TeamFilesError["kind"]) => new TeamFilesError(kind, { status: 0, kind })
    expect(stopsTheBatch(err("quota"))).toBe(true)
    expect(stopsTheBatch(err("unauthorized"))).toBe(true)
    expect(stopsTheBatch(err("conflict"))).toBe(false)
    expect(stopsTheBatch(new Error("disk"))).toBe(false)
  })
})
