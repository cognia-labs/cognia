import fs from "node:fs"
import path from "node:path"
import { createHash, randomUUID } from "node:crypto"
import type { WorkspaceReviewRequest } from "./workflow-review"
import type { RemoteWorkflowWorkspace } from "@/lib/task-workspace/remote-workflow"
import { realAuthSecretFs } from "./auth-secret-store"
import { withGuardSync } from "./file-lock"

type Binding = Omit<RemoteWorkflowWorkspace, "client" | "signal" | "onClose">
export interface WorkspaceRecovery {
  /** Private local profile. Never use a project directory. */
  home: string
  /** Existing, Git-ignored coordination directory shared by all participating Hosts. */
  directory: string
  readerBinding?: boolean
  preserve?: boolean
  /** Explicit session renewal in the private catalog. Never extend a live grant. */
  renewal?: boolean
  mode: "new" | "resume" | "reauthorize" | "pending"
}
export type Entry = {
  slot: number
  phase: "reserving" | "apply" | "applied" | "rollback"
  apply: WorkspaceReviewRequest
  rollbackId?: string
}
type RecordV1 = {
  version: 1
  binding: string
  expiresAt: number
  pid: number
  nonce: string
  entry: Entry | null
}
export type WorkspaceJournal = ReturnType<typeof openWorkspaceJournal>
export const digest = (s: string) => createHash("sha256").update(s).digest("hex")

export class WorkspaceRecoveryError extends Error {
  constructor(readonly reason: "conflict" | "unconfirmed" | "occupied" | "invalid") {
    super("Remote recovery " + reason)
  }
}
function check(value: unknown): asserts value {
  if (!value) throw new WorkspaceRecoveryError("invalid")
}
function active(pid: number) {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH"
  }
}

// Only the authenticated Host can open this profile. Never persist the SDK,
// tickets, caller capabilities, plugin proposal queue or child identities.
export function openWorkspaceJournal(scope: Binding, identity: string, options: WorkspaceRecovery) {
  const { home, mode, directory } = options
  const {
    spaceId,
    runId,
    sessionId,
    workflowId,
    root,
    path: target,
    headOid,
    sha256,
    expiresAt,
    propose,
  } = scope
  check(
    path.isAbsolute(home) && identity && Date.now() < expiresAt && Number.isSafeInteger(expiresAt)
  )
  check(
    /^\.[A-Za-z0-9_-]+$/.test(directory) &&
      directory.toLowerCase() !== ".git" &&
      !target.startsWith(directory + "/") &&
      target !== directory
  )
  const resource = digest(JSON.stringify([spaceId, runId, root, target]))
  const binding = digest(
    JSON.stringify([
      identity,
      resource,
      directory,
      sessionId,
      workflowId,
      headOid,
      sha256,
      propose,
      // Do not move legacy journals or reinterpret a guarded intent on downgrade.
      ...(scope.guardedWrites ? ["guarded-v1"] : []),
    ])
  )
  // Keep the existing journal namespace so a pending intent cannot be skipped.
  const dir = path.join(home, "kit-recovery")
  // Readers own no remote claims. Isolate their recovery from the single writer.
  const key =
    options.readerBinding && !propose
      ? digest(JSON.stringify([resource, sessionId, scope.squadId ?? null]))
      : resource
  const file = path.join(dir, key + ".json")
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const stat = fs.lstatSync(dir)
  check(
    stat.isDirectory() &&
      (process.platform === "win32" ||
        ((stat.mode & 0o077) === 0 && stat.uid === process.getuid?.()))
  )
  const nonce = randomUUID()
  const guard = <T>(fn: () => T) => withGuardSync(file + ".lock", fn)
  function load(opening = false): RecordV1 | null {
    if (!fs.existsSync(file)) return null
    const meta = fs.lstatSync(file)
    check(
      meta.isFile() &&
        meta.nlink === 1 &&
        meta.size <= 16 * 1024 * 1024 &&
        (process.platform === "win32" || ((meta.mode & 0o077) === 0 && meta.uid === stat.uid))
    )
    const data = JSON.parse(fs.readFileSync(file, "utf8")) as RecordV1
    check(
      data.version === 1 &&
        Number.isSafeInteger(data.expiresAt) &&
        Number.isSafeInteger(data.pid) &&
        data.pid >= 0 &&
        typeof data.nonce === "string"
    )
    if (
      opening &&
      mode === "new" &&
      data.entry === null &&
      data.expiresAt <= Date.now() &&
      !active(data.pid)
    )
      return null
    check(data.binding === binding)
    if (
      opening &&
      (mode === "reauthorize" ||
        (mode === "resume" && options.renewal && data.expiresAt !== expiresAt))
    )
      check(data.expiresAt <= Date.now() && expiresAt > data.expiresAt)
    else check(data.expiresAt === expiresAt)
    const e = data.entry
    if (e !== null) {
      check(
        propose &&
          Number.isSafeInteger(e.slot) &&
          e.slot > 0 &&
          ["reserving", "apply", "applied", "rollback"].includes(e.phase)
      )
      const a = e.apply
      check(
        a.action === "apply" &&
          a.beforeSha256 === sha256 &&
          a.afterSha256 !== sha256 &&
          digest(a.before) === sha256 &&
          digest(a.after) === a.afterSha256
      )
      check(
        a.spaceId === spaceId &&
          a.runId === runId &&
          a.sessionId === sessionId &&
          a.workflowId === workflowId &&
          a.headOid === headOid &&
          a.root === root &&
          a.path === target
      )
      check(
        typeof a.reviewId === "string" &&
          a.reviewId &&
          typeof a.proposalId === "string" &&
          a.proposalId
      )
      check(e.phase !== "rollback" || (typeof e.rollbackId === "string" && e.rollbackId))
    }
    return data
  }
  function commit(entry: Entry | null, pid = process.pid) {
    const temp = file + "." + randomUUID()
    try {
      realAuthSecretFs.write(
        temp,
        JSON.stringify({ version: 1, binding, nonce, pid, entry, expiresAt }),
        0o600
      )
      fs.renameSync(temp, file)
      if (process.platform !== "win32") {
        const fd = fs.openSync(dir, "r")
        try {
          fs.fsyncSync(fd)
        } finally {
          fs.closeSync(fd)
        }
      }
    } finally {
      realAuthSecretFs.remove(temp)
    }
  }
  let entry = guard(() => {
    const old = load(true)
    if (old && active(old.pid)) throw new WorkspaceRecoveryError("occupied")
    check(
      (mode === "new" && !old) ||
        (mode === "pending" && !old?.entry) ||
        ((mode === "resume" || mode === "reauthorize") && old)
    )
    commit(old?.entry ?? null)
    return old?.entry ?? null
  })
  let closed = false
  return {
    directory,
    resource,
    get entry() {
      return entry
    },
    save(next: Entry | null) {
      guard(() => {
        check(!closed && load()?.nonce === nonce)
        commit(next)
        entry = next
      })
    },
    close(preserve = false) {
      if (closed) return
      guard(() => {
        if (load()?.nonce !== nonce) return
        if (entry || preserve) commit(entry, 0)
        else realAuthSecretFs.remove(file)
        closed = true
      })
    },
  }
}
