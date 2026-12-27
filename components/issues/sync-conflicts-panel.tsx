"use client"

/**
 * Open sync conflicts of the active workspace (spec 2026-09-06, D2).
 *
 * The engine already picked a winner by timestamp and wrote it. This panel
 * exists so a person can see what lost and put it back with one click. When
 * the board refuses that value (a run owns the status), the conflict stays
 * listed and the panel says why. When the field was edited after the conflict
 * was recorded, the answer writes nothing: the panel shows what the field
 * holds now and asks again.
 * Below them it lists the remote changes the board could not take yet. They
 * need no answer: each later sync reads them again.
 * Sits beside `CollabConflictsPanel`, which handles the collaboration plane's
 * own revision conflicts through the outbound queue. The two look alike on
 * purpose and stay separate because their resolutions go to different
 * places: one re-writes a local field, the other re-submits a queued patch.
 */

import { useState } from "react"
import { useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { useClientLiveQuery } from "@/hooks/data"
import {
  listWaitingRemoteChanges,
  listWorkspaceSyncConflicts,
  resolveSyncConflict,
  type OpenSyncConflict,
  type SyncConflictAnswer,
  type WaitingRemoteChange,
} from "@/lib/issues/sync/conflicts"
import { ConflictResolutionActions, useConflictResolution } from "./conflict-resolution-actions"

export interface SyncConflictsPanelProps {
  /** Workspace id. Nothing renders without one. */
  projectId: string | null | undefined
  /** Identifier per issue id, so a row says `MERC-4` and not an opaque id. */
  identifiersById?: ReadonlyMap<string, string>
  onOpenIssue?: (issueId: string) => void
}

function printValue(value: unknown): string {
  if (value === null || value === undefined) return ""
  if (typeof value === "string") return value
  if (typeof value === "number") return String(value)
  if (typeof value === "object" && !Array.isArray(value)) {
    // An assignee (`IssueActor`) or a cycle (`RecordedCycle`).
    const { label, name, externalId } = value as Record<string, unknown>
    const text = label ?? name ?? externalId
    if (typeof text === "string") return text
  }
  if (Array.isArray(value)) return value.join(", ")
  return JSON.stringify(value)
}

export function SyncConflictsPanel({
  projectId,
  identifiersById,
  onOpenIssue,
}: SyncConflictsPanelProps) {
  const t = useTranslations("issues.syncConflicts")
  const tStatus = useTranslations("issues.status")
  const { busyId, error, run } = useConflictResolution()
  const conflicts = useClientLiveQuery(
    () => (projectId ? listWorkspaceSyncConflicts(projectId) : Promise.resolve([])),
    [projectId],
    [] as OpenSyncConflict[]
  )
  const waiting = useClientLiveQuery(
    () => (projectId ? listWaitingRemoteChanges(projectId) : Promise.resolve([])),
    [projectId],
    [] as WaitingRemoteChange[]
  )
  /** What a field turned out to hold when an answer found it edited, by conflict. */
  const [changed, setChanged] = useState<ReadonlyMap<string, unknown>>(new Map())
  const [answeredElsewhere, setAnsweredElsewhere] = useState(false)
  // A conflict already shows the refused value and asks about it.
  const unasked = (waiting ?? []).filter(
    (change) =>
      !conflicts?.some(
        (conflict) => conflict.issueId === change.issueId && conflict.field === change.field
      )
  )
  if (!conflicts?.length && unasked.length === 0) {
    return answeredElsewhere ? (
      <p role="status" className="text-xs text-muted-foreground">
        {t("alreadyResolved")}
      </p>
    ) : null
  }

  // A refused write keeps the conflict open; say why through the same
  // error line a failed resolution uses.
  const resolve = (conflict: OpenSyncConflict, answer: SyncConflictAnswer) =>
    run(conflict.eventId, async () => {
      setAnsweredElsewhere(false)
      const seen = changed.has(conflict.eventId)
        ? { currentValue: changed.get(conflict.eventId) }
        : undefined
      const result = await resolveSyncConflict(conflict, answer, { kind: "human" }, seen)
      if (result.status === "changed") {
        setChanged((known) => new Map(known).set(conflict.eventId, result.currentValue))
        return
      }
      setChanged((known) => {
        const next = new Map(known)
        next.delete(conflict.eventId)
        return next
      })
      if (result.status === "already-resolved") setAnsweredElsewhere(true)
      if (result.status === "refused") throw new Error(t(`refused.${result.reason}`))
    })

  const issueLink = (issueId: string) => {
    const label = identifiersById?.get(issueId) ?? issueId
    return onOpenIssue ? (
      <button
        type="button"
        className="font-mono hover:underline"
        onClick={() => onOpenIssue(issueId)}
      >
        {label}
      </button>
    ) : (
      <span className="font-mono">{label}</span>
    )
  }

  return (
    <Card className="border-amber-500/50" data-testid="sync-conflicts-panel">
      <CardHeader className="pb-2">
        <CardTitle className="text-sm">
          {conflicts?.length
            ? t("title", { count: conflicts.length })
            : t("waitingTitle", { count: unasked.length })}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        {conflicts?.length ? (
          <p className="text-xs text-muted-foreground">{t("description")}</p>
        ) : null}
        {(conflicts ?? []).map((conflict) => (
          <div
            key={conflict.eventId}
            className="space-y-2 rounded-md border p-3"
            data-testid={`sync-conflict-${conflict.eventId}`}
          >
            <p className="flex flex-wrap items-center gap-2 text-xs font-medium">
              {issueLink(conflict.issueId)}
              <span>{t(`field.${conflict.field}`)}</span>
              <span className="text-muted-foreground">
                {t("via", { provider: conflict.provider })}
              </span>
              <span className="text-muted-foreground">{t(`kept.${conflict.winner}`)}</span>
            </p>
            <div className="grid gap-2 md:grid-cols-2">
              <div>
                <p className="mb-1 text-xs text-muted-foreground">{t("localValue")}</p>
                <pre className="max-h-32 overflow-auto rounded bg-muted p-2 text-[11px] whitespace-pre-wrap">
                  {printValue(conflict.localValue)}
                </pre>
              </div>
              <div>
                <p className="mb-1 text-xs text-muted-foreground">{t("remoteValue")}</p>
                <pre className="max-h-32 overflow-auto rounded bg-muted p-2 text-[11px] whitespace-pre-wrap">
                  {printValue(conflict.remoteValue)}
                </pre>
              </div>
            </div>
            {changed.has(conflict.eventId) ? (
              <div className="space-y-2" data-testid={`sync-conflict-changed-${conflict.eventId}`}>
                <p role="status" className="text-xs">
                  {t("changedSince")}
                </p>
                <pre className="max-h-32 overflow-auto rounded bg-muted p-2 text-[11px] whitespace-pre-wrap">
                  {printValue(changed.get(conflict.eventId)) || t("empty")}
                </pre>
                <Button
                  size="sm"
                  disabled={busyId === conflict.eventId}
                  onClick={() => void resolve(conflict, "current")}
                  data-testid={`sync-conflict-keep-current-${conflict.eventId}`}
                >
                  {t("keepCurrent")}
                </Button>
              </div>
            ) : null}
            <ConflictResolutionActions
              disabled={busyId === conflict.eventId}
              keepLocal={{
                label: t("keepLocal"),
                recommended: conflict.winner === "local" && !changed.has(conflict.eventId),
                onSelect: () => void resolve(conflict, "local"),
                testId: `sync-conflict-keep-local-${conflict.eventId}`,
              }}
              keepRemote={{
                label: t("keepRemote"),
                recommended: conflict.winner === "remote" && !changed.has(conflict.eventId),
                onSelect: () => void resolve(conflict, "remote"),
                testId: `sync-conflict-keep-remote-${conflict.eventId}`,
              }}
            />
          </div>
        ))}
        {unasked.length > 0 ? (
          <div className="space-y-1" data-testid="sync-waiting-changes">
            {conflicts?.length ? (
              <p className="text-xs font-medium">{t("waitingTitle", { count: unasked.length })}</p>
            ) : null}
            <p className="text-xs text-muted-foreground">{t("waitingDescription")}</p>
            <ul className="space-y-1 text-xs">
              {unasked.map((change) => (
                <li
                  key={`${change.issueId}:${change.provider}:${change.label}:${change.field}`}
                  className="flex flex-wrap items-center gap-2"
                >
                  {issueLink(change.issueId)}
                  <span>
                    {t("waitingChange", {
                      field: t(`field.${change.field}`),
                      value:
                        change.field === "status" && change.value
                          ? tStatus(change.value)
                          : (change.value ?? t("empty")),
                      source: change.label,
                    })}
                  </span>
                  <span className="text-muted-foreground">{t(`refused.${change.reason}`)}</span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {answeredElsewhere ? (
          <p role="status" className="text-xs text-muted-foreground">
            {t("alreadyResolved")}
          </p>
        ) : null}
        {error ? (
          <p role="status" className="text-xs text-destructive">
            {t("failed", { reason: error })}
          </p>
        ) : null}
      </CardContent>
    </Card>
  )
}
