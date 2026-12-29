"use client"

/**
 * The targets a workflow's steps act on, and whether runs nobody watches may
 * use them (`lib/workflow/runtime/target-grants.ts`, ADR-0285).
 *
 * `VersionTargets` stands in the publish settings, for the version in
 * production. `RefusedTargets` stands with the approvals, for the runs that had
 * nobody to ask. The rows are kept by the Host that runs the workflow, so a
 * paired client shows neither.
 */

import Link from "next/link"
import { useLiveQuery } from "dexie-react-hooks"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { getDb } from "@/lib/db/schema"
import {
  listRefusedTargets,
  listVersionTargets,
  setTargetGranted,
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

export function VersionTargets({ versionId }: { versionId: string }) {
  const t = useTranslations("workflows.approvals.targets")
  const rows = useLiveQuery(() => listVersionTargets(versionId), [versionId])
  const answer = useAnswer()
  if (!rows?.length) return null
  return (
    <section
      aria-label={t("title")}
      className="space-y-2 rounded border border-border bg-muted/30 p-2"
      data-testid="workflow-version-targets"
    >
      <div className="space-y-1">
        <p className="text-xs font-medium">{t("title")}</p>
        <p className="text-[11px] text-muted-foreground">{t("hint")}</p>
      </div>
      <ul className="space-y-2">
        {rows.map((row) => {
          const id = `workflow-target-${row.id}`
          return (
            <li key={row.id} className="flex items-start justify-between gap-3">
              <div className="min-w-0 space-y-0.5">
                <Label htmlFor={id} className="text-xs break-words">
                  {row.label}
                </Label>
                <p className="text-[11px] break-words text-muted-foreground">
                  <TargetSource row={row} />
                </p>
                {row.refusedAt !== undefined ? (
                  <p className="text-[11px] text-destructive">
                    {t("refusedAt", { date: new Date(row.refusedAt).toLocaleString() })}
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
        })}
      </ul>
    </section>
  )
}

export function RefusedTargets() {
  const t = useTranslations("workflows.approvals.targets")
  const refused = useLiveQuery(async () => {
    const rows = await listRefusedTargets()
    const workflows = await getDb().workflows.bulkGet(rows.map((row) => row.workflowId))
    return rows.map((row, i) => ({ row, workflow: workflows[i]?.name ?? row.workflowId }))
  }, [])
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
      {refused.map(({ row, workflow }) => (
        <Card key={row.id}>
          <CardContent className="flex flex-wrap items-start justify-between gap-3 p-4">
            <div className="min-w-0 flex-1 space-y-1">
              <p className="text-sm font-medium break-words">{row.label}</p>
              <p className="text-xs break-words text-muted-foreground">
                {workflow} · <TargetSource row={row} />
              </p>
              <p className="text-xs text-muted-foreground">
                {t("refusedAt", { date: new Date(row.refusedAt!).toLocaleString() })}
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
