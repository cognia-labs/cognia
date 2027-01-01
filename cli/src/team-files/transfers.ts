/**
 * The `files` command's transfers (ADR-0262), apart from how they are shown:
 * what an upload of local paths writes where, one file's upload with resume,
 * and one file's (or a folder's) download.
 *
 * Every upload states its base. By default it is the version the path holds
 * now, read just before, so the upload adds a version on top of it and fails
 * with a conflict if someone else wrote in between; a path with nothing at it
 * must stay empty. `force` writes regardless, and `if-absent` leaves an
 * existing path alone. Content identical to the current version adds nothing.
 */

import fs from "node:fs/promises"
import path from "node:path"

import { type TeamFilesClient } from "@/lib/team-files/client"
import { downloadTeamFile, TeamFileIntegrityError } from "@/lib/team-files/download"
import { TeamFilesError } from "@/lib/team-files/errors"
import { joinTeamPath, normalizeTeamPath, teamPathKey } from "@/lib/team-files/location"
import {
  hashTeamFileSource,
  uploadTeamFile,
  type TeamFileUploadProgress,
} from "@/lib/team-files/upload"
import { mediaTypeForFileName } from "@/lib/utils/media-type"
import type { TeamFileEntry, TeamFilePrecondition, TeamFileVersion } from "@/types/team-files"

import type { TeamFilesConnection } from "./connection"
import {
  localDownloadTarget,
  openLocalFileSource,
  walkLocalTree,
  type LocalTreeSkip,
} from "./local-files"
import { samePrecondition, type UploadResumeStore } from "./resume-store"

/** A local file already at the download destination, with other content. */
export class LocalFileExistsError extends Error {
  constructor(
    readonly dest: string,
    readonly directory: boolean
  ) {
    super(
      directory
        ? `${dest} is a directory`
        : `${dest} already exists with other content; pass --force to replace it`
    )
    this.name = "LocalFileExistsError"
  }
}

// ── Upload ──────────────────────────────────────────────────────────────────

export type UploadMode = "default" | "force" | "if-absent"

export interface UploadSource {
  absolute: string
  isDirectory: boolean
}

export interface UploadPlanItem {
  localPath: string
  /** The normalized team path it is written to. */
  target: string
}

export interface UploadPlan {
  items: UploadPlanItem[]
  /** Links and special files a directory held; never uploaded. */
  skipped: LocalTreeSkip[]
  /** Local names the server would refuse (a control character, too long, …). */
  invalid: { localPath: string; error: Error }[]
}

/** Whether there is a folder at `folder`, with or without anything in it. */
export async function teamFolderExists(
  client: TeamFilesClient,
  workspaceId: string,
  folder: string
): Promise<boolean> {
  if (!folder) return true
  const page = await client.list(workspaceId, { prefix: folder, limit: 1 })
  if (page.items.length > 0) return true
  // A listing says nothing about an empty folder; the folder around it does.
  const key = teamPathKey(folder)
  const parent = folder.slice(0, Math.max(folder.lastIndexOf("/"), 0))
  for await (const item of client.listAll(workspaceId, {
    foldersOnly: true,
    ...(parent ? { prefix: parent } : {}),
  })) {
    if (item.kind === "folder" && teamPathKey(item.path) === key) return true
  }
  return false
}

/**
 * Where each local file goes. One file to a destination that is not written
 * as a folder (`team:ws/a.txt`) goes to that path, unless the path is an
 * existing folder; anything else goes into the destination folder, each
 * directory as a folder of its own name, as `cp -r` would.
 */
export async function planUpload(input: {
  client: TeamFilesClient
  workspaceId: string
  sources: UploadSource[]
  dest: { path: string; folder: boolean }
}): Promise<UploadPlan> {
  const plan: UploadPlan = { items: [], skipped: [], invalid: [] }
  const add = (localPath: string, ...parts: string[]) => {
    try {
      plan.items.push({ localPath, target: normalizeTeamPath(joinTeamPath(...parts)) })
    } catch (error) {
      plan.invalid.push({ localPath, error: error as Error })
    }
  }
  let intoFolder =
    input.dest.folder || input.sources.length > 1 || input.sources.some((s) => s.isDirectory)
  if (!intoFolder) {
    const only = input.sources[0]
    const existing = await input.client.lookup(input.workspaceId, input.dest.path)
    if (existing || !(await teamFolderExists(input.client, input.workspaceId, input.dest.path))) {
      add(only.absolute, existing?.path ?? input.dest.path)
      return plan
    }
    intoFolder = true
  }
  for (const source of input.sources) {
    const name = path.basename(source.absolute).normalize("NFC")
    if (!source.isDirectory) {
      add(source.absolute, input.dest.path, name)
      continue
    }
    const tree = await walkLocalTree(source.absolute)
    plan.skipped.push(...tree.skipped)
    for (const file of tree.files) add(file.absolute, input.dest.path, name, file.relative)
  }
  return plan
}

export interface UploadOutcome {
  status: "uploaded" | "unchanged" | "skipped" | "failed"
  localPath: string
  path: string
  versionId?: string
  byteLength?: number
  sha256?: string
  /** Bytes an earlier run had already sent. */
  resumedBytes?: number
  error?: unknown
}

export interface UploadContext {
  connection: Pick<TeamFilesConnection, "client" | "transfers" | "orgId" | "serverUrl">
  workspaceId: string
  store: UploadResumeStore
  mode: UploadMode
  /** A media type for every file; otherwise each file's own from its name. */
  mediaType?: string
  now: () => number
  retryDelayMs?: number
  signal?: AbortSignal
  onProgress?: (item: UploadPlanItem, progress: TeamFileUploadProgress) => void
}

/** Abort an upload nobody will finish; it would only hold quota until it lapsed. */
async function abandon(ctx: UploadContext, uploadId: string): Promise<void> {
  await ctx.connection.client.abortUpload(ctx.workspaceId, uploadId).catch(() => undefined)
  ctx.store.remove(uploadId)
}

/** Upload one file, resuming what an earlier run left. Never throws; a failure is an outcome. */
export async function uploadOne(item: UploadPlanItem, ctx: UploadContext): Promise<UploadOutcome> {
  const { client } = ctx.connection
  const base = { localPath: item.localPath, path: item.target }
  let opened: Awaited<ReturnType<typeof openLocalFileSource>> | undefined
  try {
    opened = await openLocalFileSource(item.localPath)
    let current: TeamFileEntry | null = null
    if (ctx.mode !== "force") {
      current = await client.lookup(ctx.workspaceId, item.target)
      if (current && ctx.mode === "if-absent") {
        return { ...base, status: "skipped", path: current.path }
      }
    }
    const target = current?.path ?? item.target
    const precondition: TeamFilePrecondition =
      ctx.mode === "force"
        ? { kind: "force" }
        : current
          ? { kind: "baseVersion", versionId: current.currentVersion.id }
          : { kind: "mustNotExist" }
    const mediaType = ctx.mediaType ?? mediaTypeForFileName(target)
    const sha256 =
      ctx.store.digestFor(item.localPath, opened.size, opened.mtimeMs) ??
      (await hashTeamFileSource(opened.source, {
        signal: ctx.signal,
        onProgress: (done, total) => ctx.onProgress?.(item, { phase: "hashing", done, total }),
      }))
    if (
      current &&
      ctx.mode === "default" &&
      current.currentVersion.sha256 === sha256 &&
      current.currentVersion.byteLength === opened.size
    ) {
      return {
        ...base,
        path: target,
        status: "unchanged",
        versionId: current.currentVersion.id,
        byteLength: opened.size,
        sha256,
      }
    }

    // Earlier runs' uploads to this destination: the same content on the same
    // base resumes by itself (same idempotency key); the same content on
    // another base may only need committing; anything else is dropped.
    const pathKey = teamPathKey(target)
    const earlier = ctx.store.forDestination(
      ctx.connection.serverUrl,
      ctx.connection.orgId,
      ctx.workspaceId,
      pathKey
    )
    for (const record of earlier) {
      const sameBytes = record.sha256 === sha256 && record.size === opened.size
      if (sameBytes) {
        const view = await client.upload(ctx.workspaceId, record.uploadId).catch(() => null)
        // If an earlier attempt's server commit already succeeded (receipt was lost),
        // recover that committed version idempotently instead of creating a new version
        // on top of a teammate's later edit (even under --force).
        if (view?.committedVersionId) {
          const committed = await client.complete(ctx.workspaceId, record.uploadId)
          for (const done of earlier) ctx.store.remove(done.uploadId)
          return {
            ...base,
            path: committed.entry.path,
            status: "uploaded",
            versionId: committed.version.id,
            byteLength: committed.version.byteLength,
            sha256: committed.version.sha256,
            resumedBytes: committed.version.byteLength,
          }
        }
        if (record.mediaType === mediaType && samePrecondition(record.precondition, precondition)) {
          continue
        }
        if (view && view.upload.status === "completed" && !view.committedVersionId) {
          const committed = await client.complete(ctx.workspaceId, record.uploadId, {
            path: target,
            precondition,
          })
          for (const done of earlier) ctx.store.remove(done.uploadId)
          return {
            ...base,
            path: committed.entry.path,
            status: "uploaded",
            versionId: committed.version.id,
            byteLength: committed.version.byteLength,
            sha256: committed.version.sha256,
            resumedBytes: committed.version.byteLength,
          }
        }
      }
      await abandon(ctx, record.uploadId)
    }

    const localPath = item.localPath
    const size = opened.size
    const mtimeMs = opened.mtimeMs
    const uploaded = await uploadTeamFile({
      client: ctx.connection.transfers,
      workspaceId: ctx.workspaceId,
      path: target,
      source: opened.source,
      mediaType,
      precondition,
      sha256,
      reuseCommitted: true,
      ...(ctx.retryDelayMs !== undefined ? { retryDelayMs: ctx.retryDelayMs } : {}),
      ...(ctx.signal ? { signal: ctx.signal } : {}),
      onProgress: (progress) => ctx.onProgress?.(item, progress),
      onReserved: (view, key) => {
        ctx.store.save({
          uploadId: view.upload.id,
          idempotencyKey: key,
          serverUrl: ctx.connection.serverUrl,
          orgId: ctx.connection.orgId,
          workspaceId: ctx.workspaceId,
          path: target,
          pathKey,
          localPath,
          size,
          mtimeMs,
          sha256,
          mediaType,
          precondition,
          expiresAt: view.upload.expiresAt,
          createdAt: ctx.now(),
        })
      },
    })
    for (const record of ctx.store.forDestination(
      ctx.connection.serverUrl,
      ctx.connection.orgId,
      ctx.workspaceId,
      pathKey
    )) {
      ctx.store.remove(record.uploadId)
    }
    return {
      ...base,
      path: uploaded.committed.entry.path,
      status: "uploaded",
      versionId: uploaded.committed.version.id,
      byteLength: uploaded.committed.version.byteLength,
      sha256: uploaded.sha256,
      resumedBytes: uploaded.resumedBytes,
    }
  } catch (error) {
    return { ...base, status: "failed", error }
  } finally {
    await opened?.close().catch(() => undefined)
  }
}

/**
 * Whether a failure would fail every other file too (a credential, a role,
 * quota, the server), so a multi-file upload or download stops at it.
 */
export function stopsTheBatch(error: unknown): boolean {
  return (
    error instanceof TeamFilesError &&
    [
      "unauthorized",
      "forbidden",
      "disabled",
      "feature_unavailable",
      "quota",
      "unavailable",
      "rate_limited",
    ].includes(error.kind)
  )
}

// ── Download ────────────────────────────────────────────────────────────────

export interface DownloadOutcome {
  status: "downloaded" | "unchanged" | "failed"
  path: string
  dest: string
  versionId?: string
  byteLength?: number
  sha256?: string
  resumedBytes?: number
  error?: unknown
}

export interface DownloadContext {
  connection: Pick<TeamFilesConnection, "transfers">
  workspaceId: string
  /** Replace a local file with other content. */
  force: boolean
  retryDelayMs?: number
  signal?: AbortSignal
  onProgress?: (path: string, done: number, total: number) => void
}

async function localState(
  dest: string
): Promise<{ kind: "missing" } | { kind: "directory" } | { kind: "file"; size: number }> {
  try {
    const stat = await fs.stat(dest)
    return stat.isDirectory() ? { kind: "directory" } : { kind: "file", size: stat.size }
  } catch {
    return { kind: "missing" }
  }
}

async function localDigest(file: string): Promise<{ sha256: string; size: number }> {
  const opened = await openLocalFileSource(file)
  try {
    return { sha256: await hashTeamFileSource(opened.source), size: opened.size }
  } finally {
    await opened.close()
  }
}

/** Download one version of an entry to `dest`, resuming a partial one. Never throws. */
export async function downloadOne(
  input: { entry: TeamFileEntry; version: TeamFileVersion; dest: string },
  ctx: DownloadContext
): Promise<DownloadOutcome> {
  const { entry, version, dest } = input
  const base = { path: entry.path, dest, versionId: version.id }
  try {
    const state = await localState(dest)
    if (state.kind === "directory") throw new LocalFileExistsError(dest, true)
    if (state.kind === "file" && !ctx.force) {
      // Reject size mismatches before hashing potentially large local files.
      if (state.size !== version.byteLength) {
        throw new LocalFileExistsError(dest, false)
      }
      const local = await localDigest(dest)
      if (local.sha256 === version.sha256 && local.size === version.byteLength) {
        return {
          ...base,
          status: "unchanged",
          byteLength: version.byteLength,
          sha256: version.sha256,
        }
      }
      throw new LocalFileExistsError(dest, false)
    }
    const target = await localDownloadTarget(
      dest,
      {
        entryId: entry.id,
        versionId: version.id,
        byteLength: version.byteLength,
        sha256: version.sha256,
      },
      { overwrite: ctx.force }
    )
    try {
      const result = await downloadTeamFile({
        client: ctx.connection.transfers,
        workspaceId: ctx.workspaceId,
        entryId: entry.id,
        version: { id: version.id, byteLength: version.byteLength, sha256: version.sha256 },
        sink: target.sink,
        ...(ctx.retryDelayMs !== undefined ? { retryDelayMs: ctx.retryDelayMs } : {}),
        ...(ctx.signal ? { signal: ctx.signal } : {}),
        onProgress: (done, total) => ctx.onProgress?.(entry.path, done, total),
      })
      try {
        await target.commit()
      } catch (commitError) {
        const isExists =
          typeof commitError === "object" &&
          commitError !== null &&
          "code" in commitError &&
          (commitError as { code?: unknown }).code === "EEXIST"
        if (isExists && !ctx.force) {
          const local = await localDigest(dest).catch(() => null)
          if (local && local.sha256 === version.sha256 && local.size === version.byteLength) {
            return {
              ...base,
              status: "unchanged",
              byteLength: version.byteLength,
              sha256: version.sha256,
            }
          }
          throw new LocalFileExistsError(dest, false)
        }
        throw commitError
      }
      return {
        ...base,
        status: "downloaded",
        byteLength: result.byteLength,
        sha256: result.sha256,
        resumedBytes: result.resumedBytes,
      }
    } catch (error) {
      if (error instanceof TeamFileIntegrityError || error instanceof LocalFileExistsError) {
        await target.abort().catch(() => undefined)
      } else {
        await target.preservePartial().catch(() => undefined)
      }
      throw error
    }
  } catch (error) {
    return { ...base, status: "failed", error }
  }
}

/**
 * Every file under `prefix` and where it lands under `outDir`, keeping the
 * folder structure. A path that would land outside `outDir` is refused.
 */
export async function planDownloadTree(input: {
  client: TeamFilesClient
  workspaceId: string
  prefix: string
  outDir: string
}): Promise<{ items: { entry: TeamFileEntry; dest: string }[]; unsafe: string[] }> {
  const items: { entry: TeamFileEntry; dest: string }[] = []
  const unsafe: string[] = []
  const depth = input.prefix ? input.prefix.split("/").length : 0
  const root = path.resolve(input.outDir)
  for await (const item of input.client.listAll(input.workspaceId, {
    ...(input.prefix ? { prefix: input.prefix } : {}),
    recursive: true,
  })) {
    if (item.kind !== "file") continue
    const segments = item.path.split("/").slice(depth)
    const dest = path.resolve(root, ...segments)
    const relative = path.relative(root, dest)
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
      unsafe.push(item.path)
      continue
    }
    items.push({ entry: item, dest })
  }
  return { items, unsafe }
}
