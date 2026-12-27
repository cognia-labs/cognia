"use client"

/**
 * The runs this one came from and led to. Each may be a run of another
 * workflow, and one that the history no longer keeps is named without a link.
 */

import { Fragment, type ReactNode } from "react"
import Link from "next/link"
import { useLiveQuery } from "dexie-react-hooks"
import { useTranslations } from "next-intl"

import { getDb } from "@/lib/db/schema"
import { listChildWorkflowRuns } from "@/lib/db/workflows"
import { workflowRunHref } from "@/lib/workflow/runs/run-href"
import type { WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"

/** Sub-workflow runs linked by name; the rest are counted. */
const MAX_LINKED_CHILDREN = 5

export function RunLineage({
  run,
  onHost,
}: {
  run: WorkflowRunRow
  /** The run is the paired Host's, which may have runs this device has no row for. */
  onHost: boolean
}) {
  const t = useTranslations("workflows.runs.detail.lineage")
  const { parentRunId, retryOfRunId } = run.lineage ?? {}
  const replays = run.replayedByRunIds ?? []
  const relatedIds = [parentRunId, retryOfRunId, ...replays].filter((id) => id !== undefined)
  const key = JSON.stringify(relatedIds)
  const related = useLiveQuery(async () => {
    const rows = await getDb().workflowRuns.bulkGet(JSON.parse(key) as string[])
    return new Map(rows.flatMap((row) => (row ? [[row.id, row.workflowId] as const] : [])))
  }, [key])
  const children = useLiveQuery(
    async () => (onHost ? [] : listChildWorkflowRuns(run)),
    [run.id, run.startedAt, run.completedAt, onHost]
  )

  const linkTo = (runId: string, label: string): ReactNode => {
    const known = related?.get(runId)
    // Which workflow it belongs to only matters while the run is not found; the
    // page reads the rest off the run.
    if (!known && related && !onHost) return t("gone", { run: label })
    return (
      <Link className="underline" href={workflowRunHref(known ?? run.workflowId, runId)}>
        {label}
      </Link>
    )
  }

  const parts: ReactNode[] = []
  if (parentRunId) parts.push(linkTo(parentRunId, t("parent")))
  if (retryOfRunId) parts.push(linkTo(retryOfRunId, t("retryOf")))
  replays.forEach((id, index) => parts.push(linkTo(id, t("replay", { number: index + 1 }))))
  if (children?.length) {
    parts.push(
      <>
        {t("children", { count: children.length })}
        {children.slice(0, MAX_LINKED_CHILDREN).map((child) => (
          <Fragment key={child.id}>
            {" "}
            <Link className="underline" href={workflowRunHref(child.workflowId, child.id)}>
              {child.workflowSnapshot.name}
            </Link>
          </Fragment>
        ))}
      </>
    )
  }
  return parts.map((part, index) => (
    <span key={index}>
      {" · "}
      {part}
    </span>
  ))
}
