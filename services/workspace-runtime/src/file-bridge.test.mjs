import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { WorkspaceFileBridge } from "./file-bridge.mjs"

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cognia-runtime-"))
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "cognia-outside-"))
  await fs.writeFile(path.join(root, "upload.txt"), "safe")
  await fs.writeFile(path.join(outside, "secret.txt"), "secret")
  await fs.symlink(path.join(outside, "secret.txt"), path.join(root, "escape.txt"))
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true })
    await fs.rm(outside, { recursive: true, force: true })
  })
  return { root }
}

test("resolves uploads inside the workspace and rejects traversal/symlink escape", async (t) => {
  const { root } = await fixture(t)
  const bridge = new WorkspaceFileBridge({ workspaceRoot: root })
  assert.deepEqual(await bridge.resolveUploads(["upload.txt"]), [
    await fs.realpath(path.join(root, "upload.txt")),
  ])
  for (const outside of ["../secret.txt", "escape.txt", path.join(root, "upload.txt")]) {
    await assert.rejects(() => bridge.resolveUploads([outside]), {
      code: "browser_upload_path_denied",
      message: "upload path is outside workspace",
    })
  }
  await assert.rejects(() => bridge.resolveUploads(["missing.txt"]), {
    code: "browser_upload_not_found",
  })
  await assert.rejects(() => bridge.resolveUploads(["."]), { code: "browser_upload_invalid" })
  await assert.rejects(() => bridge.resolveUploads(undefined), { code: "browser_upload_invalid" })
})

test("enforces upload count and size quotas", async (t) => {
  const { root } = await fixture(t)
  const bridge = new WorkspaceFileBridge({
    workspaceRoot: root,
    maxUploadFiles: 1,
    maxUploadFileBytes: 3,
  })
  await assert.rejects(() => bridge.resolveUploads(["upload.txt", "upload.txt"]), {
    code: "browser_upload_invalid",
    message: "too many upload files",
  })
  await assert.rejects(() => bridge.resolveUploads(["upload.txt"]), {
    code: "browser_upload_too_large",
  })
})

test("quarantines downloads until the user explicitly saves or deletes them", async (t) => {
  const { root } = await fixture(t)
  const bridge = new WorkspaceFileBridge({ workspaceRoot: root })
  const pending = await bridge.quarantineDownload("session-1", "report.txt", Buffer.from("ok"))
  assert.equal(pending.state, "quarantined")
  assert.equal(await fs.readFile(path.join(root, "report.txt")).catch(() => null), null)

  const saved = await bridge.saveDownload(pending.id, "report.txt")
  assert.equal(saved.state, "saved")
  assert.equal(await fs.readFile(path.join(root, "report.txt"), "utf8"), "ok")

  const disposable = await bridge.quarantineDownload("session-1", "delete.txt", Buffer.from("x"))
  for (const [target, code] of [
    ["report.txt", "browser_download_target_exists"],
    ["../report.txt", "browser_download_target_invalid"],
    ["missing/report.txt", "browser_download_target_invalid"],
    [undefined, "browser_download_target_invalid"],
  ]) {
    await assert.rejects(bridge.saveDownload(disposable.id, target), { code }, target)
  }
  await assert.rejects(bridge.saveDownload("unknown", "x"), { code: "browser_download_not_found" })
  await bridge.deleteDownload(disposable.id)
  assert.equal(bridge.listDownloads("session-1").length, 1)
})

test("quarantineDownloadFromPath streams from disk without reading into heap and enforces quota", async (t) => {
  const { root } = await fixture(t)
  const sourceDir = await fs.mkdtemp(path.join(os.tmpdir(), "cognia-dl-src-"))
  t.after(() => fs.rm(sourceDir, { recursive: true, force: true }))
  const smallPath = path.join(sourceDir, "small.bin")
  const largePath = path.join(sourceDir, "large.bin")
  await fs.writeFile(smallPath, "streamed-ok")
  await fs.writeFile(largePath, "too-big-payload")

  const bridge = new WorkspaceFileBridge({ workspaceRoot: root, maxDownloadFileBytes: 12 })
  const pending = await bridge.quarantineDownloadFromPath("session-1", "out.bin", smallPath)
  assert.equal(pending.state, "quarantined")
  assert.equal(pending.size, 11)
  const saved = await bridge.saveDownload(pending.id, "out.bin")
  assert.equal(saved.state, "saved")
  assert.equal(await fs.readFile(path.join(root, "out.bin"), "utf8"), "streamed-ok")

  await assert.rejects(
    () => bridge.quarantineDownloadFromPath("session-1", "large.bin", largePath),
    /too large/
  )
})

test("parallel reservations share quota and a saved file cannot be saved again", async (t) => {
  const { root } = await fixture(t)
  const bridge = new WorkspaceFileBridge({ workspaceRoot: root, maxSessionDownloadBytes: 4 })
  const outcomes = await Promise.allSettled(
    [1, 2].map((n) => bridge.quarantineDownload("session", String(n), "safe"))
  )
  assert.equal(outcomes.filter((result) => result.status === "fulfilled").length, 1)
  const [item] = bridge.listDownloads("session")
  await bridge.saveDownload(item.id, "first")
  await assert.rejects(bridge.saveDownload(item.id, "second"), {
    code: "browser_download_not_ready",
    message: "download already saved",
  })
})
