/**
 * The local half of a memory command a paired client sends to its host.
 *
 * A paired client (phone, a browser on a headless host, a desktop driving a
 * remote host) is queue-first: the `/memory` console command enters the
 * durable outbound queue as `memory_mutate`, the host applies the
 * authoritative write through `manageMemory` (policy, PII, evidence, vectors,
 * tombstones), and this module moves the local mirror the same way so the
 * console does not sit on stale rows until the next sync pull.
 *
 * What it deliberately does NOT do is repeat the host's work. A mirror has no
 * vector sink and writes no tombstone — a deletion is the host's claim to make,
 * and a local tombstone would be a second, competing one. Commands whose
 * outcome only the host can compute (a new row's id, a revision restore, a
 * table-wide clear's tombstones, retrieval counters) are left to the pull that
 * follows the host's answer. What it DOES own is the part a mirror may: field
 * validation, the version bump, and one audit row saying the mirror moved.
 *
 * If the host refuses the command, its answer carries the host's own version of
 * the memories the command named, which overwrites whatever this module did
 * (`applyCurrentMemories`). Rows arriving from the host never overwrite an edit
 * that is still queued: {@link reapplyQueuedMemoryCommands} puts it back.
 */

import {
  invalidateMemory,
  moveMemoryToNamespace,
  restoreArchivedMemory,
  setMemoryPinned,
  updateMemory,
  getMemory,
} from "@/lib/db/memories"
import { appendMemoryAuditEvent } from "@/lib/db/memory-governance"
import { captureDatabaseScope, getDb, type DatabaseScopeSnapshot } from "@/lib/db/schema"
import type { MemoryAuditAction } from "@cognia/memory/types"
import { listClearTargets } from "@/lib/memory/control-plane/clear-targets"
import { parseManageMemoryCommand } from "@/lib/memory/control-plane/command-wire"
import { memoryCommandTargets } from "@/lib/memory/control-plane/command-targets"
import type { ManageMemoryCommand } from "@/lib/memory/control-plane/manage"

export interface MirroredMemoryResult {
  ok: boolean
  /** `deferred` = nothing to mirror; the host's answer arrives with the next pull. */
  reason?: "deferred" | "failed"
}

/**
 * Apply one queued console command to the local mirror.
 *
 * Never throws: the authoritative write is already queued, so a mirror failure
 * must not surface as a failed user action. The next `syncMemories` pull
 * reconciles whatever the mirror got wrong.
 */
export async function applyMirroredMemoryCommand(
  command: ManageMemoryCommand,
  scope: DatabaseScopeSnapshot = captureDatabaseScope(),
  options: { /** False when the same command moves the mirror again. */ audit?: boolean } = {}
): Promise<MirroredMemoryResult> {
  const auditMirror = async (memoryId: string, action: MemoryAuditAction): Promise<void> => {
    if (options.audit === false || !scope.isActive()) return
    await appendMemoryAuditEvent({ action, memoryId, reason: "mirror" }).catch(() => undefined)
  }
  try {
    scope.assertActive()
    switch (command.kind) {
      case "pin":
        await setMemoryPinned(command.id, command.pinned)
        await auditMirror(command.id, command.pinned ? "pinned" : "unpinned")
        return { ok: true }
      case "update": {
        const text = command.patch.text?.trim()
        await updateMemory(command.id, {
          ...command.patch,
          ...(text ? { text, bumpVersion: true } : {}),
          // No local revision: the host keeps it and syncs it down.
          skipRevision: true,
          evidenceState: "supported",
          reviewStatus: command.patch.reviewStatus ?? "verified",
          ...(command.patch.trustState ? { trustState: command.patch.trustState } : {}),
          ...(command.patch.sensitivity ? { sensitivity: command.patch.sensitivity } : {}),
          contaminationState:
            command.patch.trustState === "quarantined" ? "external-context" : "clean",
        })
        await auditMirror(command.id, "revised")
        return { ok: true }
      }
      case "review":
        await updateMemory(command.id, { reviewStatus: command.status })
        await auditMirror(command.id, command.status === "verified" ? "promoted" : "conflict")
        return { ok: true }
      case "invalidate":
        await invalidateMemory(command.id, command.supersededById)
        await auditMirror(command.id, "invalidated")
        return { ok: true }
      case "restore": {
        // No local revision: the host keeps the archive-interval snapshot.
        const restored = await restoreArchivedMemory(command.id, { skipRevision: true })
        if (restored.ok) await auditMirror(command.id, "restored")
        return { ok: true }
      }
      case "relocate": {
        const moved = await moveMemoryToNamespace(command.id, command.target)
        if (moved) await auditMirror(command.id, "relocated")
        return { ok: true }
      }
      case "delete":
        await dropFromMirror([command.id], scope)
        return { ok: true }
      case "resolve-conflict":
        await mirrorConflictResolution(command, scope, auditMirror)
        return { ok: true }
      case "clear":
      case "clear-history": {
        const rows = await listClearTargets(command)
        scope.assertActive()
        await dropFromMirror(
          rows.map((row) => row.id),
          scope
        )
        return { ok: true }
      }
      case "create":
      case "import":
      case "restore-revision":
      case "retrieval-feedback":
        return { ok: true, reason: "deferred" }
    }
  } catch {
    return { ok: false, reason: "failed" }
  }
}

async function mirrorConflictResolution(
  command: Extract<ManageMemoryCommand, { kind: "resolve-conflict" }>,
  scope: DatabaseScopeSnapshot,
  auditMirror: (memoryId: string, action: MemoryAuditAction) => Promise<void>
): Promise<void> {
  const [keep, drop] = await Promise.all([getMemory(command.keepId), getMemory(command.dropId)])
  scope.assertActive()
  if (!keep || !drop) return
  await updateMemory(command.keepId, {
    reviewStatus: "verified",
    conflictWithIds: (keep.conflictWithIds ?? []).filter((id) => id !== command.dropId),
    ...(command.mode === "merge" && command.mergedText
      ? { text: command.mergedText.trim(), bumpVersion: true, skipRevision: true }
      : {}),
  })
  await auditMirror(command.keepId, command.mode === "merge" ? "revised" : "promoted")
  scope.assertActive()
  if (command.mode === "keep-both") {
    await updateMemory(command.dropId, {
      reviewStatus: "verified",
      conflictWithIds: (drop.conflictWithIds ?? []).filter((id) => id !== command.keepId),
    })
    await auditMirror(command.dropId, "promoted")
  } else {
    await invalidateMemory(command.dropId, command.keepId)
    await auditMirror(command.dropId, "invalidated")
  }
}

/**
 * Remove rows (and their revision snapshots) from the mirror only. No
 * tombstone and no `deleted` audit: the host's delete produces both, and they
 * reach this device through the next pull.
 */
async function dropFromMirror(ids: readonly string[], scope: DatabaseScopeSnapshot): Promise<void> {
  if (ids.length === 0) return
  scope.assertActive()
  const db = getDb()
  scope.assertActive()
  await db.transaction("rw", db.memories, async () => {
    scope.assertActive()
    const owners = new Set(ids)
    const snapshots = await db.memories
      .filter((row) => row.revisionOf !== undefined && owners.has(row.revisionOf))
      .primaryKeys()
    await db.memories.bulkDelete([...ids, ...snapshots])
  })
}

/**
 * Apply again the commands still waiting for the host that touch `ids`, whose
 * rows were just replaced by the host's version.
 *
 * Only `pending` rows: the one being sent is either about to be confirmed or is
 * the refused one these rows correct. An edit made from another version is left
 * out, because the host has either applied it already or will refuse it.
 */
export async function reapplyQueuedMemoryCommands(
  ids: readonly string[],
  scope: DatabaseScopeSnapshot = captureDatabaseScope()
): Promise<void> {
  if (ids.length === 0) return
  const { listByStatus } = await import("@/lib/db/mobile-outbound-queue")
  const replaced = new Set(ids)
  for (const row of await listByStatus("pending")) {
    if (row.command !== "memory_mutate") continue
    const command = parseManageMemoryCommand(row.payload.command)
    if (!command) continue
    const targets = memoryCommandTargets(command)
    if (targets && !targets.some((id) => replaced.has(id))) continue
    if (command.kind === "update" && command.expectedVersion !== undefined) {
      if ((await getMemory(command.id))?.version !== command.expectedVersion) continue
    }
    scope.assertActive()
    await applyMirroredMemoryCommand(command, scope, { audit: false })
  }
}
