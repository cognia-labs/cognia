/**
 * Workspace file bridge mediating scoped file read, write, upload, and staging operations
 * between the browser service and the workspace filesystem.
 */

import crypto from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"

import { RemoteBrowserError } from "./browser-errors.mjs"
import { isWithin, safeFilename } from "./local-files.mjs"

/** A path under the workspace, or the refusal `code` when it does not exist. */
async function realPathOr(code, message, target) {
  try {
    return await fs.realpath(target)
  } catch (error) {
    if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") throw error
    throw new RemoteBrowserError(code, message)
  }
}

/** Scoped filesystem bridge handling file read, write, and upload staging for browser sessions. */
export class WorkspaceFileBridge {
  constructor({
    workspaceRoot,
    maxUploadFiles = 10,
    maxUploadFileBytes = 100 * 1024 * 1024,
    maxDownloadFileBytes = 250 * 1024 * 1024,
    maxSessionDownloadBytes = 1024 * 1024 * 1024,
  }) {
    this.workspaceRoot = path.resolve(workspaceRoot)
    this.quarantineRoot = path.join(this.workspaceRoot, ".cognia", "browser-downloads")
    this.maxUploadFiles = maxUploadFiles
    this.maxUploadFileBytes = maxUploadFileBytes
    this.maxDownloadFileBytes = maxDownloadFileBytes
    this.maxSessionDownloadBytes = maxSessionDownloadBytes
    this.downloads = new Map()
    this.saving = new Set()
    this.pendingBytes = new Map()
    this.ready = Promise.all([
      fs.realpath(this.workspaceRoot),
      fs.mkdir(this.quarantineRoot, { recursive: true }),
    ]).then(([realRoot]) => {
      this.realWorkspaceRoot = realRoot
    })
  }

  async resolveUploads(relativePaths) {
    await this.ready
    if (!Array.isArray(relativePaths) || relativePaths.some((item) => typeof item !== "string")) {
      throw new RemoteBrowserError("browser_upload_invalid", "upload paths are required")
    }
    if (relativePaths.length > this.maxUploadFiles) {
      throw new RemoteBrowserError("browser_upload_invalid", "too many upload files")
    }
    const outside = () =>
      new RemoteBrowserError("browser_upload_path_denied", "upload path is outside workspace")
    const resolved = []
    for (const relativePath of relativePaths) {
      if (path.isAbsolute(relativePath)) throw outside()
      const lexical = path.resolve(this.workspaceRoot, relativePath)
      if (!isWithin(this.workspaceRoot, lexical)) throw outside()
      const real = await realPathOr(
        "browser_upload_not_found",
        "upload file does not exist",
        lexical
      )
      if (!isWithin(this.realWorkspaceRoot, real)) throw outside()
      const stat = await fs.stat(real)
      if (!stat.isFile()) {
        throw new RemoteBrowserError("browser_upload_invalid", "upload path is not a file")
      }
      if (stat.size > this.maxUploadFileBytes) {
        throw new RemoteBrowserError("browser_upload_too_large", "upload file is too large")
      }
      resolved.push(real)
    }
    return resolved
  }

  async quarantineDownload(sessionId, suggestedName, bytes) {
    await this.ready
    const payload = Buffer.from(bytes)
    return this.quarantine(sessionId, suggestedName, payload.length, (target) =>
      fs.writeFile(target, payload, { flag: "wx", mode: 0o600 })
    )
  }

  /** Copy a completed browser download without buffering the file in Node. */
  async quarantineDownloadFromPath(sessionId, suggestedName, sourcePath) {
    await this.ready
    const stat = await fs.stat(sourcePath)
    if (!stat.isFile()) throw new Error("download path is not a file")
    return this.quarantine(sessionId, suggestedName, stat.size, async (target) => {
      await fs.copyFile(sourcePath, target, fs.constants.COPYFILE_EXCL)
      await fs.chmod(target, 0o600)
      if ((await fs.stat(target)).size !== stat.size) throw new Error("download size changed")
    })
  }

  async quarantine(sessionId, suggestedName, size, write) {
    if (size > this.maxDownloadFileBytes) throw new Error("download file is too large")
    const pending = this.pendingBytes.get(sessionId) ?? 0
    const currentBytes = this.listDownloads(sessionId).reduce((sum, item) => sum + item.size, 0)
    if (currentBytes + pending + size > this.maxSessionDownloadBytes) {
      throw new Error("session download quota exceeded")
    }
    const id = crypto.randomUUID()
    const filename = safeFilename(suggestedName)
    const quarantinePath = path.join(this.quarantineRoot, `${id}-${filename}`)
    this.pendingBytes.set(sessionId, pending + size)
    try {
      await write(quarantinePath)
      const record = { id, sessionId, filename, size, state: "quarantined", quarantinePath }
      this.downloads.set(id, record)
      return this.publicDownload(record)
    } catch (error) {
      if (error.code !== "EEXIST")
        await fs.rm(quarantinePath, { force: true }).catch(() => undefined)
      throw error
    } finally {
      const remaining = (this.pendingBytes.get(sessionId) ?? 0) - size
      if (remaining > 0) this.pendingBytes.set(sessionId, remaining)
      else this.pendingBytes.delete(sessionId)
    }
  }

  listDownloads(sessionId) {
    return [...this.downloads.values()]
      .filter((item) => item.sessionId === sessionId)
      .map((item) => this.publicDownload(item))
  }

  async saveDownload(id, relativePath) {
    await this.ready
    const record = this.requireDownload(id)
    const outside = () =>
      new RemoteBrowserError("browser_download_target_invalid", "save path is outside workspace")
    if (typeof relativePath !== "string" || path.isAbsolute(relativePath)) throw outside()
    const destination = path.resolve(this.workspaceRoot, relativePath)
    if (!isWithin(this.workspaceRoot, destination)) throw outside()
    const realParent = await realPathOr(
      "browser_download_target_invalid",
      "save folder does not exist",
      path.dirname(destination)
    )
    if (!isWithin(this.realWorkspaceRoot, realParent)) throw outside()
    if (record.state === "saved" || this.saving.has(id)) {
      throw new RemoteBrowserError("browser_download_not_ready", "download already saved")
    }
    this.saving.add(id)
    try {
      await fs.copyFile(
        record.quarantinePath,
        path.join(realParent, path.basename(destination)),
        fs.constants.COPYFILE_EXCL
      )
      record.state = "saved"
      record.savedRelativePath = path.relative(this.workspaceRoot, destination)
      await fs.rm(record.quarantinePath, { force: true })
    } catch (error) {
      if (error?.code !== "EEXIST") throw error
      throw new RemoteBrowserError("browser_download_target_exists", "Target file exists")
    } finally {
      this.saving.delete(id)
    }
    return this.publicDownload(record)
  }

  async readForChat(id) {
    await this.ready
    const record = this.requireDownload(id)
    if (record.state !== "quarantined" || this.saving.has(id))
      throw new Error("download is not quarantined")
    const bytes = await fs.readFile(record.quarantinePath)
    if (record.state !== "quarantined" || this.saving.has(id))
      throw new Error("download is not quarantined")
    record.state = "attached"
    return { ...this.publicDownload(record), bytes }
  }

  async deleteDownload(id) {
    await this.ready
    const record = this.requireDownload(id)
    if (record.quarantinePath) await fs.rm(record.quarantinePath, { force: true })
    this.downloads.delete(id)
  }

  async cleanupSession(sessionId) {
    for (const item of this.listDownloads(sessionId)) await this.deleteDownload(item.id)
  }

  requireDownload(id) {
    const record = this.downloads.get(id)
    if (!record) throw new RemoteBrowserError("browser_download_not_found", "download not found")
    return record
  }

  publicDownload({ quarantinePath: _quarantinePath, ...record }) {
    return { ...record }
  }
}
