/**
 * @jest-environment node
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import {
  samePrecondition,
  UploadResumeStore,
  uploadResumeDir,
  type UploadResumeRecord,
} from "./resume-store"

function record(overrides: Partial<UploadResumeRecord> = {}): UploadResumeRecord {
  return {
    uploadId: "tfu_1",
    idempotencyKey: "tfu-abc",
    serverUrl: "https://collab.test",
    orgId: "org_a",
    workspaceId: "ws_1",
    path: "Docs/a.txt",
    pathKey: "docs/a.txt",
    localPath: "/work/a.txt",
    size: 10,
    mtimeMs: 100,
    sha256: "f".repeat(64),
    mediaType: "text/plain",
    precondition: { kind: "mustNotExist" },
    expiresAt: 10_000,
    createdAt: 1,
    ...overrides,
  }
}

describe("UploadResumeStore", () => {
  let dir: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "tf-resume-"))
  })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  it("lives under the CLI home", () => {
    expect(uploadResumeDir("/h")).toBe(path.join("/h", "team-files", "uploads"))
  })

  it("keeps one 0600 file per upload and finds them by destination and source", () => {
    const store = new UploadResumeStore(path.join(dir, "uploads"))
    store.save(record())
    store.save(record({ uploadId: "tfu_2", pathKey: "other.txt", localPath: "/work/b.txt" }))
    const file = path.join(dir, "uploads", "tfu_1.json")
    if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    expect(
      store
        .forDestination("https://collab.test", "org_a", "ws_1", "docs/a.txt")
        .map((r) => r.uploadId)
    ).toEqual(["tfu_1"])
    expect(store.forDestination("https://collab.test", "org_b", "ws_1", "docs/a.txt")).toEqual([])
    expect(store.digestFor("/work/a.txt", 10, 100)).toBe("f".repeat(64))
    expect(store.digestFor("/work/a.txt", 10, 101)).toBeUndefined()
    store.remove("tfu_1")
    expect(store.list().map((r) => r.uploadId)).toEqual(["tfu_2"])
  })

  it("drops lapsed records and ignores files it cannot read", () => {
    const store = new UploadResumeStore(dir)
    store.save(record({ uploadId: "old", expiresAt: 5 }))
    store.save(record({ uploadId: "new", expiresAt: 50 }))
    fs.writeFileSync(path.join(dir, "broken.json"), "{")
    fs.writeFileSync(path.join(dir, "foreign.json"), '{"uploadId": 1}')
    store.prune(10)
    expect(store.list().map((r) => r.uploadId)).toEqual(["new"])
    expect(fs.existsSync(path.join(dir, "broken.json"))).toBe(true)
  })

  it("names an upload id safely as a file", () => {
    const store = new UploadResumeStore(dir)
    store.save(record({ uploadId: "../escape" }))
    expect(fs.readdirSync(dir)).toEqual(["..%2Fescape.json"])
    expect(store.list()[0].uploadId).toBe("../escape")
  })
})

describe("samePrecondition", () => {
  it("compares the kind and, for a base version, its id", () => {
    expect(samePrecondition({ kind: "force" }, { kind: "force" })).toBe(true)
    expect(samePrecondition({ kind: "force" }, { kind: "mustNotExist" })).toBe(false)
    expect(
      samePrecondition(
        { kind: "baseVersion", versionId: "a" },
        { kind: "baseVersion", versionId: "a" }
      )
    ).toBe(true)
    expect(
      samePrecondition(
        { kind: "baseVersion", versionId: "a" },
        { kind: "baseVersion", versionId: "b" }
      )
    ).toBe(false)
  })
})
