/**
 * Export of workflow runs. A summary says how runs went: status, times, version
 * and the kind of failure. It carries nothing a run read or wrote, so it can be
 * handed to someone who helps. The full content is a separate choice.
 *
 * The serializers are pure; `download*` hand the result to the browser.
 */

import type {
  WorkflowRunEventRow,
  WorkflowRunRow,
} from "@cognia/plugin-contract/types/workflow/visual"
import { groupStepExecutions } from "./step-executions"

function safeFileName(name: string): string {
  return name.replace(/[^a-z0-9-_]+/gi, "_") || "workflow"
}

/** Quote a CSV cell when it contains a comma, quote, or newline. */
function csvCell(value: string): string {
  if (/[",\n\r]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`
  }
  return value
}

const isoTime = (ms: number): string => new Date(ms).toISOString()

/**
 * The kind of failure without its text: a message can quote what a step was
 * given. An engine failure has a code; of a step only the error's class is known.
 */
function errorTypeOf(error: { code?: unknown; name?: unknown } | undefined): string | undefined {
  if (!error) return undefined
  const type = [error.code, error.name].find((value) => typeof value === "string" && value !== "")
  return (type as string | undefined) ?? "error"
}

export function summarizeRunForExport(run: WorkflowRunRow) {
  return {
    id: run.id,
    workflowId: run.workflowId,
    versionId: run.versionId,
    deploymentRevision: run.deploymentRevision,
    status: run.status,
    triggerKind: run.triggerKind,
    startedAt: isoTime(run.startedAt),
    completedAt: run.completedAt === undefined ? undefined : isoTime(run.completedAt),
    durationMs: run.completedAt === undefined ? undefined : run.completedAt - run.startedAt,
    attempt: run.attempt,
    errorType: errorTypeOf(run.error),
    errorStepId: run.error?.nodeId,
  }
}

/** Each execution of each step: what it was, how long it took, how it ended. */
export function summarizeStepsForExport(
  run: WorkflowRunRow,
  events: readonly WorkflowRunEventRow[]
) {
  const byStep = new Map<string, WorkflowRunEventRow[]>()
  for (const event of events) {
    if (!event.stepId) continue
    const own = byStep.get(event.stepId)
    if (own) own.push(event)
    else byStep.set(event.stepId, [event])
  }
  const typeOf = new Map(run.workflowSnapshot.nodes.map((node) => [node.id, node.type]))
  return [...byStep].flatMap(([stepId, own]) =>
    groupStepExecutions(own).executions.map((execution) => ({
      stepId,
      type: typeOf.get(stepId),
      status: execution.status,
      attempt: execution.attempt,
      iterationIndex: execution.iterationIndex,
      startedAt: isoTime(execution.firstTs),
      durationMs: execution.terminal ? execution.terminal.ts - execution.firstTs : undefined,
      errorType: execution.failed
        ? errorTypeOf((execution.failed.payload ?? {}) as { code?: unknown; name?: unknown })
        : undefined,
    }))
  )
}

const CSV_COLUMNS = [
  "id",
  "versionId",
  "status",
  "triggerKind",
  "startedAt",
  "completedAt",
  "durationMs",
  "errorType",
  "errorStepId",
] as const

/** One line per run, in the order given. */
export function runsToCsv(runs: readonly WorkflowRunRow[]): string {
  const lines = runs.map((run) => {
    const summary = summarizeRunForExport(run)
    return CSV_COLUMNS.map((column) => csvCell(String(summary[column] ?? ""))).join(",")
  })
  return [CSV_COLUMNS.join(","), ...lines].join("\n")
}

function triggerDownload(content: string, fileName: string, mime: string): void {
  const blob = new Blob([content], { type: mime })
  const url = URL.createObjectURL(blob)
  const a = document.createElement("a")
  a.href = url
  a.download = fileName
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  URL.revokeObjectURL(url)
}

/** Download the given runs as a CSV file. */
export function downloadRunsCsv(runs: readonly WorkflowRunRow[], workflowName: string): void {
  triggerDownload(runsToCsv(runs), `${safeFileName(workflowName)}-runs.csv`, "text/csv")
}

function downloadJson(value: unknown, fileName: string): void {
  triggerDownload(JSON.stringify(value, null, 2), fileName, "application/json")
}

export type RunExportContent = "summary" | "full"

/** Download the given runs as JSON. */
export function downloadRunsJson(
  runs: readonly WorkflowRunRow[],
  workflowName: string,
  content: RunExportContent
): void {
  downloadJson(
    { content, runs: content === "full" ? runs : runs.map(summarizeRunForExport) },
    `${safeFileName(workflowName)}-runs${content === "full" ? "-full" : ""}.json`
  )
}

export type RunExportCompleteness =
  "complete" | "partial" | "truncated" | "offline-snapshot" | "pruned"

export interface RunExportMetadata {
  completeness: RunExportCompleteness
  source: "local" | "host" | "local-cache"
  exportedEventCount: number
  totalEventCount?: number
  prunedAt?: number
  prunedEventCount?: number
}

/** Download one run with its steps, and how much of its log that covers. */
export function downloadRunExport(
  run: WorkflowRunRow,
  events: readonly WorkflowRunEventRow[],
  workflowName: string,
  exportMetadata: RunExportMetadata,
  content: RunExportContent
): void {
  downloadJson(
    content === "full"
      ? { content, run, events, exportMetadata }
      : {
          content,
          run: summarizeRunForExport(run),
          steps: summarizeStepsForExport(run, events),
          exportMetadata,
        },
    `${safeFileName(workflowName)}-run-${safeFileName(run.id)}${content === "full" ? "-full" : ""}.json`
  )
}
