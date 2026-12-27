/**
 * What "Sync now" should say when it finishes. Pure, so both consoles and a
 * future RPC print the same sentence from the same result.
 */

import { isMissingGithubCredential } from "@/lib/issues/sync-runner"
import type { ExternalSyncOutcome } from "@/lib/external-services/sync/types"
import type { ReportedUnownedBinding, RunWorkspaceIssueSyncResult } from "./runner"

export type SyncSummaryPart =
  "imported" | "updated" | "pushed" | "conflicts" | "queued" | "refused" | "linked" | "written"

/** Why a binding that did not fail did not finish either. */
export type SyncHeldReason = "offline" | "busy" | "cancelled" | "unfinished"

/** What did not finish, beside what did. */
export interface SyncScope {
  completed: number
  /** Every binding in scope, including the ones another project owns. */
  total: number
  held: Array<{ reason: SyncHeldReason; count: number }>
  unowned: ReportedUnownedBinding[]
}

export type SyncSummary =
  | { kind: "no-bindings" }
  | { kind: "no-credential" }
  | {
      kind: "failed"
      names: string[]
      /** Every failure is a missing GitHub credential. */
      missingCredential: boolean
      parts: Array<{ part: SyncSummaryPart; count: number }>
      scope: SyncScope
    }
  /** Every binding was read to the end and nothing changed. */
  | { kind: "up-to-date" }
  | { kind: "changed"; parts: Array<{ part: SyncSummaryPart; count: number }> }
  /** Nothing failed, but not every binding was read to the end. */
  | {
      kind: "partial"
      parts: Array<{ part: SyncSummaryPart; count: number }>
      scope: SyncScope
    }

/** Non-zero counts, in a fixed reading order. */
export function summarizeSyncParts(
  result: RunWorkspaceIssueSyncResult
): Array<{ part: SyncSummaryPart; count: number }> {
  const sum = (pick: (o: RunWorkspaceIssueSyncResult["outcomes"][number]) => number) =>
    result.outcomes.reduce((total, outcome) => total + pick(outcome), 0)
  const counts: Array<{ part: SyncSummaryPart; count: number }> = [
    { part: "imported", count: sum((o) => o.created) },
    { part: "updated", count: sum((o) => o.updated) },
    { part: "pushed", count: sum((o) => o.pushed) },
    { part: "conflicts", count: sum((o) => o.conflicts) },
    { part: "queued", count: sum((o) => o.queued) },
    { part: "refused", count: sum((o) => o.refused) },
    { part: "linked", count: sum((o) => o.linked) },
    { part: "written", count: result.mirror.results.reduce((t, r) => t + r.written, 0) },
  ]
  return counts.filter((entry) => entry.count > 0)
}

const HELD_STATUS: Partial<Record<ExternalSyncOutcome["status"], SyncHeldReason>> = {
  "deferred-offline": "offline",
  busy: "busy",
  cancelled: "cancelled",
}
const HELD_ORDER: readonly SyncHeldReason[] = ["offline", "busy", "cancelled", "unfinished"]

function syncScopeOf(result: RunWorkspaceIssueSyncResult): SyncScope {
  const held = new Map<SyncHeldReason, number>()
  const hold = (reason: SyncHeldReason, count = 1) =>
    held.set(reason, (held.get(reason) ?? 0) + count)
  let completed = 0
  let heldTotal = 0
  for (const outcome of [...result.outcomes, ...result.mirror.results]) {
    if (outcome.status === "failed" || outcome.status === "backoff") continue
    const reason = HELD_STATUS[outcome.status] ?? (outcome.truncated ? "unfinished" : undefined)
    if (reason) {
      hold(reason)
      heldTotal += 1
    } else completed += 1
  }
  const failed = result.failures.length + result.mirror.failures.length
  // A binding whose run ended with no outcome (unbound or its provider
  // replaced meanwhile) was not read, so it cannot count as up to date.
  const silent = result.bindingCount - completed - heldTotal - failed
  if (silent > 0) hold("cancelled", silent)
  return {
    completed,
    total: result.bindingCount + result.unowned.length,
    held: HELD_ORDER.flatMap((reason) => {
      const count = held.get(reason)
      return count ? [{ reason, count }] : []
    }),
    unowned: result.unowned,
  }
}

export function summarizeSync(result: RunWorkspaceIssueSyncResult): SyncSummary {
  if (result.bindingCount === 0 && result.unowned.length === 0) return { kind: "no-bindings" }
  const failures = [
    ...result.mirror.failures.map((f) => ({ name: f.repoFullName, error: f.error })),
    ...result.failures.map((f) => ({ name: f.binding.key, error: f.error })),
  ]
  const parts = summarizeSyncParts(result)
  const scope = syncScopeOf(result)
  const incomplete = scope.held.length > 0 || scope.unowned.length > 0
  if (failures.length > 0) {
    const missingCredential = failures.every((failure) => isMissingGithubCredential(failure.error))
    if (missingCredential && scope.completed === 0 && !incomplete) return { kind: "no-credential" }
    return {
      kind: "failed",
      names: failures.map((failure) => failure.name),
      missingCredential,
      parts,
      scope,
    }
  }
  if (incomplete) return { kind: "partial", parts, scope }
  return parts.length === 0 ? { kind: "up-to-date" } : { kind: "changed", parts }
}

/** `useTranslations("issues")`'s shape, narrowed to what the message needs. */
export type SyncTranslate = (key: string, values?: Record<string, string | number>) => string

/** The toast for a summary: which level, and the localized sentence. */
export function syncSummaryMessage(
  summary: SyncSummary,
  t: SyncTranslate
): { level: "success" | "info" | "error"; message: string } {
  const list = (parts: Array<{ part: SyncSummaryPart; count: number }>) =>
    parts
      .map((entry) => t(`sync.parts.${entry.part}`, { count: entry.count }))
      .join(t("sync.joiner"))
  const scopeSentences = (
    scope: SyncScope,
    parts: Array<{ part: SyncSummaryPart; count: number }>
  ): string[] => {
    const values = { completed: scope.completed, total: scope.total }
    const reasons = [
      ...scope.held.map(({ reason, count }) => t(`sync.held.${reason}`, { count })),
      ...scope.unowned.map((binding) =>
        binding.workspaceName
          ? t("sync.ownedByWorkspace", {
              name: binding.label,
              workspace: binding.workspaceName,
              project: binding.owner.name,
            })
          : t("sync.ownedByProject", { name: binding.label, project: binding.owner.name })
      ),
    ]
    // The scope says nothing the one reason does not when nothing was read.
    if (scope.completed === 0 && parts.length === 0 && reasons.length === 1) return reasons
    return [
      parts.length > 0
        ? t("sync.partialChanged", { ...values, changes: list(parts) })
        : t("sync.partial", values),
      ...reasons,
    ]
  }
  const sentences = (all: string[]) => all.join(t("sync.sentenceJoiner"))
  switch (summary.kind) {
    case "no-bindings":
      return { level: "info", message: t("sync.noBindings") }
    case "no-credential":
      return { level: "error", message: t("sync.noCredential") }
    case "up-to-date":
      return { level: "success", message: t("sync.upToDate") }
    case "changed":
      return { level: "success", message: list(summary.parts) }
    case "partial":
      return { level: "info", message: sentences(scopeSentences(summary.scope, summary.parts)) }
    case "failed": {
      const failure = summary.missingCredential
        ? t("sync.noCredential")
        : t("sync.failedBindings", { names: summary.names.join(", ") })
      const { scope, parts } = summary
      const aside =
        scope.completed > 0 || scope.held.length > 0 || scope.unowned.length > 0 || parts.length > 0
          ? scopeSentences(scope, parts)
          : []
      return { level: "error", message: sentences([...aside, failure]) }
    }
  }
}
