/**
 * When, and where it is known which, files a run may have written. A file watch
 * uses it to tell the changes its own run made from everybody else's.
 *
 * A kind is only listed as writing nothing when that is certain: a change made
 * by a step that was called harmless would count as somebody else's and start
 * the workflow again.
 */

import { getDb } from "@/lib/db/schema"
import type {
  WorkflowNodeKind,
  WorkflowRunEventRow,
} from "@cognia/plugin-contract/types/workflow/visual"
import { listRunEvents, stepResultOf, type StepEventMeta, type StepStartDetail } from "./event-log"
import type { RunWriteWindow } from "./tauri-bridge"

const WRITES_NO_FILES: ReadonlySet<string> = new Set<WorkflowNodeKind>([
  "flow.branch",
  "flow.switch",
  "flow.split",
  "flow.join",
  // The steps inside a loop report themselves.
  "flow.loop",
  "flow.break",
  "flow.continue",
  "flow.wait",
  "flow.set",
  "data.transform",
  "data.aggregate",
  "data.code",
  "data.template",
  "io.http",
  "io.output",
  "io.answer",
  "io.webhook.respond",
  "action.fs.read",
  "action.fs.list",
  "action.fs.stat",
  "action.fs.search",
  "action.approval.request",
  "action.humanInput.request",
  "action.notify.send",
  "action.connector.send",
  "action.connector.waitReply",
])

/** Past this many separate windows the whole span counts as one. */
const MAX_WINDOWS = 1_000

/**
 * The windows of a run that ended, in order. `undefined` when its record is
 * gone or incomplete, which is not the same as a run that wrote nothing.
 */
export async function readRunFileWrites(runId: string): Promise<RunWriteWindow[] | undefined> {
  const run = await getDb().workflowRuns.get(runId)
  if (!run) return undefined
  const [begun, started, ...ends] = await Promise.all([
    listRunEvents(runId, "run_started"),
    listRunEvents(runId, "step_started"),
    listRunEvents(runId, "step_completed"),
    listRunEvents(runId, "step_failed"),
    listRunEvents(runId, "step_retrying"),
  ])
  if (begun.length === 0) return undefined

  const kinds = new Map(run.workflowSnapshot.nodes.map((node) => [node.id, node.type]))
  const endOf = new Map(ends.flat().map((event) => [executionOf(event), event]))
  const exact: RunWriteWindow[] = []
  const anywhere: RunWriteWindow[] = []
  for (const event of started) {
    const kind = event.stepId === undefined ? undefined : kinds.get(event.stepId)
    if ((event.payload as StepStartDetail | undefined)?.pinned) continue
    if (kind && (kind.startsWith("trigger.") || WRITES_NO_FILES.has(kind))) continue
    const end = endOf.get(executionOf(event))
    // A step without an end was cut off, and may have gone on for a while.
    const window = { from: event.ts, to: end?.ts ?? run.completedAt ?? Date.now() }
    const paths = kind && end && pathsWritten(kind, stepResultOf(end)?.output)
    if (paths) exact.push({ ...window, paths })
    else anywhere.push(window)
  }
  const windows = [...exact, ...merged(anywhere)].sort((a, b) => a.from - b.from)
  if (windows.length <= MAX_WINDOWS) return windows
  return [{ from: windows[0].from, to: Math.max(...windows.map((window) => window.to)) }]
}

function executionOf(event: WorkflowRunEventRow): string {
  const { stepExecutionId } = (event.payload ?? {}) as StepEventMeta
  return stepExecutionId ?? `step:${event.stepId}`
}

/** The absolute paths a finished file node wrote; `undefined` when unsure. */
function pathsWritten(kind: WorkflowNodeKind, output: unknown): string[] | undefined {
  if (!output || typeof output !== "object") return undefined
  const { root, relPath, fromRelPath, toRelPath } = output as Record<string, unknown>
  const named = (() => {
    switch (kind) {
      case "action.fs.write":
      case "action.fs.mkdir":
      case "action.fs.delete":
        return [relPath]
      case "action.fs.move":
        return [fromRelPath, toRelPath]
      case "action.fs.copy":
        return [toRelPath]
      default:
        return undefined
    }
  })()
  if (typeof root !== "string" || !named?.every((path) => typeof path === "string")) {
    return undefined
  }
  return named.map((path) => `${root}/${path}`)
}

function merged(windows: RunWriteWindow[]): RunWriteWindow[] {
  const result: RunWriteWindow[] = []
  for (const window of [...windows].sort((a, b) => a.from - b.from)) {
    const last = result.at(-1)
    if (last && window.from <= last.to) last.to = Math.max(last.to, window.to)
    else result.push({ ...window })
  }
  return result
}
