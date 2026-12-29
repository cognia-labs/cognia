"use client"

/**
 * The targets a workflow's steps act on, and whether runs nobody watches may
 * use them (`lib/workflow/runtime/target-grants.ts`, ADR-0285).
 *
 * `VersionTargets` stands in the publish settings: every target of the version in
 * production, and what other versions may still use. `RefusedTargets` stands
 * with the approvals, for the runs that had nobody to ask. The rows are kept by
 * the Host that runs the workflow, so a paired client shows neither.
 */

import Link from "next/link"
import { useLiveQuery } from "dexie-react-hooks"
import { useLocale, useTranslations } from "next-intl"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import {
  listRefusedTargets,
  listWorkflowTargets,
  setTargetGranted,
  type VersionedTarget,
  type WorkflowTargetGrantRow,
} from "@/lib/workflow/runtime/target-grants"
import { workflowRunHref } from "@/lib/workflow/runs/run-href"
import { usePluginStore } from "@/stores/plugin-runtime"

function useAnswer() {
  const t = useTranslations("workflows.approvals.targets")
  return (row: WorkflowTargetGrantRow, granted: boolean) =>
    setTargetGranted(row.id, granted).catch((error: unknown) => {
      toast.error(t("failed"), {
        description: error instanceof Error ? error.message : String(error),
      })
    })
}

/** Which plugin asks, and what for. */
function TargetSource({ row }: { row: WorkflowTargetGrantRow }) {
  const t = useTranslations("workflows.approvals.targets")
  const plugin = usePluginStore((state) => state.plugins[row.pluginId]?.manifest.name)
  const name = plugin ?? row.pluginId
  return <>{row.action ? t("sourceAction", { plugin: name, action: row.action }) : name}</>
}

function VersionTargetRow({ row }: { row: VersionedTarget }) {
  const t = useTranslations("workflows.approvals.targets")
  const locale = useLocale()
  const answer = useAnswer()
  const id = `workflow-target-${row.id}`
  return (
    <li className="flex items-start justify-between gap-3">
      <div className="min-w-0 space-y-0.5">
        <Label htmlFor={id} className="text-xs break-words">
          {row.label}
        </Label>
        <p className="text-[11px] break-words text-muted-foreground">
          <TargetSource row={row} />
        </p>
        {row.refusedAt !== undefined ? (
          <p className="text-[11px] text-destructive">
            {t("refusedAt", { date: new Date(row.refusedAt).toLocaleString(locale) })}
          </p>
        ) : null}
      </div>
      <Switch
        id={id}
        checked={row.allowedAt !== undefined}
        onCheckedChange={(granted) => void answer(row, granted)}
      />
    </li>
  )
}

export function VersionTargets({
  workflowId,
  versionId,
}: {
  workflowId: string
  /** The version in production, if there is one. */
  versionId?: string
}) {
  const t = useTranslations("workflows.approvals.targets")
  const rows = useLiveQuery(() => listWorkflowTargets(workflowId), [workflowId])
  const answer = useAnswer()
  const current = rows?.filter((row) => row.versionId === versionId) ?? []
  const elsewhere =
    rows?.filter((row) => row.versionId !== versionId && row.allowedAt !== undefined) ?? []
  if (!current.length && !elsewhere.length) return null
  return (
    <section
      aria-label={t("title")}
      className="space-y-3 rounded border border-border bg-muted/30 p-2"
      data-testid="workflow-version-targets"
    >
      {current.length ? (
        <div className="space-y-2">
          <div className="space-y-1">
            <p className="text-xs font-medium">{t("title")}</p>
            <p className="text-[11px] text-muted-foreground">{t("hint")}</p>
          </div>
          <ul className="space-y-2">
            {current.map((row) => (
              <VersionTargetRow key={row.id} row={row} />
            ))}
          </ul>
        </div>
      ) : null}
      {elsewhere.length ? (
        <div className="space-y-2">
          <div className="space-y-1">
            <p className="text-xs font-medium">{t("otherTitle")}</p>
            <p className="text-[11px] text-muted-foreground">{t("otherHint")}</p>
          </div>
          <ul aria-label={t("otherTitle")} className="space-y-2">
            {elsewhere.map((row) => (
              <li key={row.id} className="flex items-start justify-between gap-3">
                <div className="min-w-0 space-y-0.5">
                  <p className="text-xs font-medium break-words">{row.label}</p>
                  <p className="text-[11px] break-words text-muted-foreground">
                    {t("version", { number: row.versionSequence })} · <TargetSource row={row} />
                  </p>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  className="h-6 shrink-0 px-2 text-[11px]"
                  aria-label={t("turnOffFor", { target: row.label, number: row.versionSequence })}
                  onClick={() => void answer(row, false)}
                >
                  {t("turnOff")}
                </Button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  )
}

export function RefusedTargets() {
  const t = useTranslations("workflows.approvals.targets")
  const locale = useLocale()
  const refused = useLiveQuery(listRefusedTargets, [])
  const answer = useAnswer()
  if (!refused?.length) return null
  return (
    <section
      aria-label={t("refusedTitle")}
      className="space-y-2"
      data-testid="workflow-refused-targets"
    >
      <div className="space-y-1">
        <h2 className="text-sm font-medium">{t("refusedTitle")}</h2>
        <p className="text-xs text-muted-foreground">{t("refusedHint")}</p>
      </div>
      {refused.map((row) => (
        <Card key={row.id}>
          <CardContent className="flex flex-wrap items-start justify-between gap-3 p-4">
            <div className="min-w-0 flex-1 space-y-1">
              <p className="text-sm font-medium break-words">{row.label}</p>
              <p className="text-xs break-words text-muted-foreground">
                {row.workflowName} ·{" "}
                {t(row.inProduction ? "version" : "versionNotLive", {
                  number: row.versionSequence,
                })}{" "}
                · <TargetSource row={row} />
              </p>
              <p className="text-xs text-muted-foreground">
                {t("refusedAt", { date: new Date(row.refusedAt!).toLocaleString(locale) })}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" onClick={() => void answer(row, true)}>
                {t("allow")}
              </Button>
              <Button size="sm" variant="outline" onClick={() => void answer(row, false)}>
                {t("keepBlocked")}
              </Button>
              {row.refusedRunId ? (
                <Button asChild size="sm" variant="ghost">
                  <Link href={workflowRunHref(row.workflowId, row.refusedRunId)}>
                    {t("openRun")}
                  </Link>
                </Button>
              ) : null}
            </div>
          </CardContent>
        </Card>
      ))}
    </section>
  )
}
