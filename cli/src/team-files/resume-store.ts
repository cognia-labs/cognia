/**
 * What the `files` command remembers about uploads it has not finished
 * (ADR-0262): one 0600 file per upload under `~/.cognia/team-files/uploads/`,
 * named by the server's upload id.
 *
 * The server already resumes an upload: the same idempotency key (target,
 * content and base) answers with the same upload and the parts it holds. This
 * record adds what only this machine knows:
 *
 * - the digest of a local file that has not changed since (same path, size
 *   and modification time), so resuming a large file does not hash it again;
 * - which earlier uploads to the same destination are now pointless (other
 *   content), so they are aborted instead of holding quota until they expire;
 * - an upload whose bytes all arrived but whose commit was refused (the file
 *   changed on the server), so `--force` can commit those bytes instead of
 *   sending them again.
 *
 * A record is removed once its destination has a committed version.
 */

import fs from "node:fs"
import path from "node:path"

import type { TeamFilePrecondition } from "@/types/team-files"

import { writeAtomicFileSync } from "../util/fs"

export interface UploadResumeRecord {
  uploadId: string
  idempotencyKey: string
  serverUrl: string
  orgId: string
  workspaceId: string
  /** The target path, and its case-insensitive key. */
  path: string
  pathKey: string
  /** The local file, as it was when hashed. */
  localPath: string
  size: number
  mtimeMs: number
  sha256: string
  mediaType: string
  precondition: TeamFilePrecondition
  /** When the server lets the upload lapse (epoch ms). */
  expiresAt: number
  createdAt: number
}

/** The file operations the store needs; injected in tests. */
export interface ResumeStoreFs {
  list(dir: string): string[]
  read(file: string): string | null
  write(file: string, content: string): void
  remove(file: string): void
}

const MODE_0600 = 0o600
const MODE_0700 = 0o700

export const realResumeStoreFs: ResumeStoreFs = {
  list: (dir) => {
    try {
      return fs.readdirSync(dir)
    } catch {
      return []
    }
  },
  read: (file) => {
    try {
      return fs.readFileSync(file, "utf8")
    } catch {
      return null
    }
  },
  write: (file, content) => {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: MODE_0700 })
    writeAtomicFileSync(file, content, MODE_0600)
  },
  remove: (file) => {
    fs.rmSync(file, { force: true })
  },
}

/** `<home>/team-files/uploads`. */
export function uploadResumeDir(home: string): string {
  return path.join(home, "team-files", "uploads")
}

function isRecord(value: unknown): value is UploadResumeRecord {
  if (!value || typeof value !== "object") return false
  const record = value as Record<string, unknown>
  return (
    typeof record.uploadId === "string" &&
    typeof record.serverUrl === "string" &&
    typeof record.orgId === "string" &&
    typeof record.workspaceId === "string" &&
    typeof record.pathKey === "string" &&
    typeof record.localPath === "string" &&
    typeof record.size === "number" &&
    typeof record.mtimeMs === "number" &&
    typeof record.sha256 === "string" &&
    typeof record.expiresAt === "number" &&
    typeof record.precondition === "object" &&
    record.precondition !== null
  )
}

/** Whether two preconditions name the same base. */
export function samePrecondition(a: TeamFilePrecondition, b: TeamFilePrecondition): boolean {
  if (a.kind !== b.kind) return false
  return a.kind !== "baseVersion" || a.versionId === (b as { versionId: string }).versionId
}

export class UploadResumeStore {
  private cache = new Map<string, { raw: string; record: UploadResumeRecord }>()

  constructor(
    readonly dir: string,
    private readonly fsImpl: ResumeStoreFs = realResumeStoreFs
  ) {}

  private file(uploadId: string): string {
    return path.join(this.dir, `${encodeURIComponent(uploadId)}.json`)
  }

  /** Every readable record; an unreadable file is left alone. Reconciles against
   * current directory entries so concurrent processes adding/removing files remain visible
   * while avoiding re-parsing unchanged records. */
  list(): UploadResumeRecord[] {
    const names = new Set(this.fsImpl.list(this.dir).filter((name) => name.endsWith(".json")))
    for (const cachedName of this.cache.keys()) {
      if (!names.has(cachedName)) this.cache.delete(cachedName)
    }
    const records: UploadResumeRecord[] = []
    for (const name of names) {
      const existing = this.cache.get(name)
      if (existing) {
        records.push(existing.record)
        continue
      }
      const raw = this.fsImpl.read(path.join(this.dir, name))
      if (!raw) continue
      try {
        const parsed = JSON.parse(raw) as unknown
        if (isRecord(parsed)) {
          this.cache.set(name, { raw, record: parsed })
          records.push(parsed)
        }
      } catch {
        // Half-written by a crashed run: not ours to guess at.
      }
    }
    return records
  }

  save(record: UploadResumeRecord): void {
    const raw = JSON.stringify(record, null, 2)
    this.fsImpl.write(this.file(record.uploadId), raw)
    this.cache.set(`${encodeURIComponent(record.uploadId)}.json`, { raw, record })
  }

  remove(uploadId: string): void {
    this.fsImpl.remove(this.file(uploadId))
    this.cache.delete(`${encodeURIComponent(uploadId)}.json`)
  }

  /** Records the server has let lapse are dropped. */
  prune(now: number): void {
    for (const record of this.list()) {
      if (record.expiresAt <= now) this.remove(record.uploadId)
    }
  }

  /** The digest of `localPath` when a record saw it at this size and time. */
  digestFor(localPath: string, size: number, mtimeMs: number): string | undefined {
    return this.list().find(
      (record) =>
        record.localPath === localPath && record.size === size && record.mtimeMs === mtimeMs
    )?.sha256
  }

  /** Every record for one destination, on one server and org. */
  forDestination(
    serverUrl: string,
    orgId: string,
    workspaceId: string,
    pathKey: string
  ): UploadResumeRecord[] {
    return this.list().filter(
      (record) =>
        record.serverUrl === serverUrl &&
        record.orgId === orgId &&
        record.workspaceId === workspaceId &&
        record.pathKey === pathKey
    )
  }
}
