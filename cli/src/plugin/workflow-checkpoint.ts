import { randomUUID } from "node:crypto"
import type { GuardedWorkflowMutation } from "@/lib/task-workspace/remote-workflow"
import {
  digest,
  WorkspaceRecoveryError,
  type Entry,
  type WorkspaceJournal,
} from "./workflow-journal"
import type { WorkspaceReviewRequest } from "./workflow-review"
import type { WorkspaceClient } from "./workflow-transport"

type GuardedKey = {
  root: string
  path: string
  operationId: string
  expectedSha256: string
  sha256: string
}
type GuardedState = "committed" | "rejected" | "fenced" | "pending" | "unknown"
type GuardedAction = { action: "write"; content: string } | { action: "status" | "fence" }

export interface ClaimClient {
  workspaceFileWriteGuarded?(
    input: GuardedKey & GuardedAction
  ): Promise<GuardedKey & { state: GuardedState }>
  workspaceFileList?(input: { root: string; path: string; limit: number }): Promise<{
    root: string
    path: string
    truncated: boolean
    entries: Array<{ path: string; kind: string }>
  }>
  workspaceFileWrite?(input: {
    root: string
    path: string
    encoding: "utf8"
    content: string
    overwrite: false
    createParents: false
  }): Promise<unknown>
}

async function requestGuarded(client: WorkspaceClient, key: GuardedKey, action: GuardedAction) {
  if (!client.workspaceFileWriteGuarded) throw new WorkspaceRecoveryError("invalid")
  const receipt = await client.workspaceFileWriteGuarded({ ...key, ...action }).catch(() => {
    throw new WorkspaceRecoveryError("unconfirmed")
  })
  if (
    !receipt ||
    Object.entries(key).some(([k, v]) => receipt[k as keyof GuardedKey] !== v) ||
    !["committed", "rejected", "fenced", "pending", "unknown"].includes(receipt.state)
  )
    throw new WorkspaceRecoveryError("unconfirmed")
  return receipt.state
}

/** A new, unissued id must be unknown. Probe before creating any claim. */
export async function probeGuardedWrites(
  client: WorkspaceClient,
  { root, path, sha256 }: { root: string; path: string; sha256: string }
) {
  const state = await requestGuarded(
    client,
    { root, path, operationId: randomUUID(), expectedSha256: sha256, sha256 },
    { action: "status" }
  )
  if (state !== "unknown") throw new WorkspaceRecoveryError("invalid")
}

export type WorkspaceCheckpoint = ReturnType<typeof createWorkspaceCheckpoint>
export function createWorkspaceCheckpoint(
  journal: WorkspaceJournal,
  scope: { root: string; path: string; sessionId: string; guardedWrites?: boolean },
  connected: () => Promise<WorkspaceClient>
) {
  const { root, path: target } = scope
  const dir = journal.directory
  // Preserve the on-disk coordination protocol used by earlier Hosts.
  const prefix = dir + "/kit-" + journal.resource + "-"
  const key = (e: Entry) => prefix + e.slot
  const token = (e: Entry) => digest(e.apply.reviewId)
  const conflict = () => new WorkspaceRecoveryError("conflict")
  async function read(path: string) {
    const file = await (
      await connected()
    )
      .workspaceFileRead({ root, path, maxBytes: path === target ? 1048576 : 128 })
      .catch(() => {
        throw new WorkspaceRecoveryError("unconfirmed")
      })
    if (
      file.root !== root ||
      file.path !== path ||
      file.kind !== "text" ||
      file.encoding !== "utf8" ||
      file.truncated !== false ||
      file.bytes !== Buffer.byteLength(file.content) ||
      digest(file.content) !== file.sha256
    )
      throw conflict()
    return file.content
  }
  async function list() {
    const client = await connected()
    if (!client.workspaceFileList) throw conflict()
    const listing = await client.workspaceFileList({ root, path: dir, limit: 1000 }).catch(() => {
      throw new WorkspaceRecoveryError("unconfirmed")
    })
    if (
      listing.root !== root ||
      listing.path !== dir ||
      listing.truncated !== false ||
      listing.entries.length > 1000
    )
      throw conflict()
    return {
      total: listing.entries.length,
      items: new Set(
        listing.entries
          .filter((x) => x.kind === "file" && x.path.startsWith(prefix))
          .map((x) => x.path)
      ),
    }
  }
  // Providers must implement overwrite=false as exclusive creation. Never modify or delete
  // a predecessor's claim. The release is another immutable, owner-bound file.
  async function publish(path: string, content: string) {
    const client = await connected()
    if (!client.workspaceFileWrite) throw conflict()
    try {
      await client.workspaceFileWrite({
        root,
        path,
        encoding: "utf8",
        content,
        overwrite: false,
        createParents: false,
      })
    } catch {
      // A lost creation acknowledgement may already have published this token.
    }
    if ((await read(path)) !== content) throw new WorkspaceRecoveryError("occupied")
  }
  async function held(e: Entry) {
    const { items } = await list()
    if (!items.has(key(e)) || (await read(key(e))) !== token(e)) throw conflict()
    if (!items.has(key(e) + ".done")) return true
    if ((await read(key(e) + ".done")) !== token(e)) throw conflict()
    return false
  }
  async function release(e: Entry) {
    if (await held(e)) await publish(key(e) + ".done", token(e))
    journal.save(null)
  }
  let committed: Entry | undefined
  let rejected: Entry | undefined
  async function resolveGuarded(
    e: Entry,
    send: boolean
  ): ReturnType<GuardedWorkflowMutation["resolve"]> {
    const a = e.apply
    const undo = e.phase === "rollback"
    const operationId = undo ? e.rollbackId : a.reviewId
    if (
      !operationId ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(operationId) ||
      a.sessionId !== scope.sessionId ||
      a.path !== target ||
      a.root !== root ||
      journal.entry !== e
    )
      throw conflict()
    const before = undo ? a.after : a.before
    const after = undo ? a.before : a.after
    const key = {
      root,
      path: target,
      operationId,
      expectedSha256: undo ? a.afterSha256 : a.beforeSha256,
      sha256: undo ? a.beforeSha256 : a.afterSha256,
    }
    if (digest(before) !== key.expectedSha256 || digest(after) !== key.sha256) throw conflict()
    const invoke = async (action: GuardedAction) => requestGuarded(await connected(), key, action)
    // A failed response (including a malformed receipt) never retries content.
    const reply = send
      ? await invoke({ action: "write", content: after }).catch(() => undefined)
      : undefined
    let state = reply ?? (await invoke({ action: "status" }))
    if (state === "unknown") {
      // A request can still arrive after a status read. Only a serialized
      // tombstone for this exact id can exclude its future execution.
      if (e.phase === "applied" || (await read(target)) !== before || !(await held(e)))
        throw new WorkspaceRecoveryError("unconfirmed")
      state = await invoke({ action: "fence" })
    }
    if (state === "committed") {
      if (rejected === e) throw conflict()
      committed = e
      return reply === "committed" ? "committed" : "reconciled"
    }
    if (state !== "rejected" && state !== "fenced") throw new WorkspaceRecoveryError("unconfirmed")
    if (committed === e || e.phase === "applied" || (await read(target)) !== before)
      throw conflict()
    rejected = e
    return "rejected"
  }
  async function cancelRejected(e: Entry) {
    if (journal.entry !== e || rejected !== e) throw conflict()
    if (e.phase === "rollback") {
      if (!(await held(e))) throw conflict()
      journal.save({ phase: "applied", apply: e.apply, slot: e.slot })
    } else await release(e)
    rejected = undefined
  }
  function guarded(request: WorkspaceReviewRequest, onCancel: () => void): GuardedWorkflowMutation {
    let dispatched = false
    return {
      async resolve(send) {
        const e = journal.entry
        if (
          !e ||
          e.phase !== request.action ||
          (e.phase === "rollback" ? e.rollbackId : e.apply.reviewId) !== request.reviewId ||
          request.sessionId !== scope.sessionId ||
          (send && dispatched)
        )
          throw conflict()
        dispatched = true
        return resolveGuarded(e, send)
      },
      async cancel() {
        if (!rejected || (rejected.rollbackId ?? rejected.apply.reviewId) !== request.reviewId)
          throw conflict()
        await cancelRejected(rejected)
        onCancel()
      },
    }
  }
  return {
    ...(scope.guardedWrites ? { guarded } : {}),
    get applied() {
      return journal.entry?.phase === "applied" ? journal.entry.apply : undefined
    },
    async prepare(request: WorkspaceReviewRequest) {
      if (request.sessionId !== scope.sessionId || request.root !== root || request.path !== target)
        throw conflict()
      const previous = journal.entry
      if (request.action === "rollback") {
        if (previous?.phase !== "applied" || !(await held(previous))) throw conflict()
        if (
          scope.guardedWrites &&
          (request.before !== previous.apply.after ||
            request.after !== previous.apply.before ||
            request.beforeSha256 !== previous.apply.afterSha256 ||
            request.afterSha256 !== previous.apply.beforeSha256 ||
            request.reviewId === previous.apply.reviewId)
        )
          throw conflict()
        return
      }
      if (previous) throw new WorkspaceRecoveryError("occupied")
      const { items, total } = await list()
      const slot = 1 + Array.from(items).filter((p) => !p.endsWith(".done")).length
      if (items.size !== (slot - 1) * 2 || total > 998) throw new WorkspaceRecoveryError("occupied")
      for (let i = 1; i < slot; i++)
        if (!items.has(prefix + i) || !items.has(prefix + i + ".done")) throw conflict()
      if (
        slot > 1 &&
        (await read(prefix + (slot - 1))) !== (await read(prefix + (slot - 1) + ".done"))
      )
        throw conflict()
      const e: Entry = { apply: request, phase: "reserving", slot }
      journal.save(e)
      try {
        await publish(key(e), token(e))
      } catch (err) {
        if (err instanceof WorkspaceRecoveryError && err.reason === "occupied") journal.save(null)
        throw err
      }
    },
    issue(request: WorkspaceReviewRequest) {
      const e = journal.entry
      if (!e) throw conflict()
      if (
        request.action === "apply" &&
        e.phase === "reserving" &&
        e.apply.reviewId === request.reviewId
      )
        journal.save({ ...e, phase: "apply" })
      else if (request.action === "rollback" && e.phase === "applied")
        journal.save({ ...e, phase: "rollback", rollbackId: request.reviewId })
      else throw conflict()
    },
    async cancelReservation() {
      const e = journal.entry
      if (e?.phase === "reserving") await release(e)
    },
    async inspect() {
      const e = journal.entry
      if (!e) return {}
      if (e.phase === "reserving") {
        // A late exclusive create may still arrive after the previous Host died.
        // Resolve that one metadata token without dispatching the graph write.
        try {
          await publish(key(e), token(e))
        } catch (error) {
          if (!(error instanceof WorkspaceRecoveryError && error.reason === "occupied")) throw error
          journal.save(null)
          return {}
        }
        await release(e)
        return {}
      }
      const rollback = e.phase === "rollback"
      const { before, after, reviewId, afterSha256, beforeSha256 } = e.apply
      if (scope.guardedWrites && (await resolveGuarded(e, false)) === "rejected") {
        // The lease still has to verify the exact prior Git and graph state
        // before confirm() releases a claim or restores rollback eligibility.
        if (!rollback) return {}
        if (!(await held(e))) throw conflict()
        return { digest: afterSha256, action: "apply", id: reviewId, phase: "applied" } as const
      }
      const value = await read(target)
      if (value !== (rollback ? before : after)) {
        if (e.phase !== "applied" && value === (rollback ? after : before))
          throw new WorkspaceRecoveryError("unconfirmed")
        throw conflict()
      }
      if (!(await held(e)) && !rollback) throw conflict()
      return {
        digest: rollback ? beforeSha256 : afterSha256,
        action: rollback ? "rollback" : "apply",
        id: rollback ? e.rollbackId : reviewId,
        phase: e.phase,
      } as const
    },
    async confirm() {
      const e = journal.entry
      if (!e) return
      if (scope.guardedWrites) {
        if (e === rejected) return cancelRejected(e)
        if (e !== committed) throw new WorkspaceRecoveryError("unconfirmed")
      }
      if (e.phase === "rollback") await release(e)
      else if (e.phase === "apply") journal.save({ ...e, phase: "applied" })
    },
  }
}
