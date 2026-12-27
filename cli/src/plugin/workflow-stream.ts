import type { UIMessage } from "ai"
import { redactSecrets } from "@cognia/redact"
import { isTerminalRunStatus } from "@cognia/plugin-contract/types/execution/run"
import { isSquadRunPart } from "@/lib/chat/parts-extensions"
import { getAgentTeamRun, listAgentTeamChildRuns } from "@/lib/db/agent-team-runtime"
import { getExecutionRun, listVisibleExecutionRunEvents } from "@/lib/db/execution-runs"
import { dispatchRunControl, type RunControlOutcome } from "@/lib/execution/run-control-dispatch"
import { readSquadRunReport } from "@/lib/squads/squad/squad-run-report"
import { squadRunSteps } from "@/lib/squads/squad/squad-run-steps"
import type {
  WorkflowTarget,
  WorkflowSquad,
  WorkflowControl,
} from "@/lib/task-workspace/workflow-channel"
import { useAgentTeamStore } from "@/stores/squads/agent-team-store/store"
import type { SessionChatSlice, useChatStore } from "@/stores/chat"

interface StreamOptions extends WorkflowTarget {
  leaseKey: string
  store: typeof useChatStore
  send: (frame: object) => void
}

// This is a display projection for the local owner. Do not serialize send
// options, raw provider envelopes, approval capabilities, or file handles.
const privateField =
  /^(?:__proto__|constructor|prototype|providerMetadata|toolMetadata|toolResultMetadata|mcpContent|approval|credentials?|auth(?:orization)?|api[-_]?key|password|secret|(?:access|refresh|id)?[-_]?token|headers?|cwd|(?:workspace|repo)?root|workingDirectory|additionalDirectories|apiBase|baseUrl|signedUrl|connection|descriptor)$/i
function displayText(value: string) {
  return redactSecrets(
    value
      .replace(/(?:wss?:\/\/|file:\/\/|https?:\/\/[^\s"'<>?]+\?)[^\s"'<>]+/gi, "[redacted]")
      .replace(/\/(?:Users|home|root|private|var\/folders)\/[^\s"'<>]*/g, "[redacted]")
  ).redacted
}
export function displayField(key: string, value: unknown): unknown {
  if (privateField.test(key)) return undefined
  if (typeof value !== "string") return value
  // The SDK flattens MCP tool results into text. Apply the same projection to
  // those payloads as to a structured tool result.
  if ((key === "output" || key === "input") && /^\s*[\[{]/.test(value)) {
    try {
      return JSON.stringify(JSON.parse(value), displayField)
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      // Streaming tool input can be partial JSON.
    }
  }
  return displayText(value)
}
function displayMessage({ id, role, parts, metadata }: UIMessage) {
  const visible =
    metadata && typeof metadata === "object"
      ? Object.fromEntries(
          Object.entries(metadata).filter(([key]) =>
            [
              "createdAt",
              "branchGroupId",
              "branchParentId",
              "replyId",
              "turnId",
              "timestamp",
              "authorName",
            ].includes(key)
          )
        )
      : undefined
  return JSON.parse(
    JSON.stringify(
      { id, role, parts, ...(visible && Object.keys(visible).length ? { metadata: visible } : {}) },
      displayField
    )
  ) as UIMessage
}

const actions: WorkflowControl[] = ["pause", "resume", "stop"]

// Local teammate dispatch persists children even when the execution journal
// has no step events. Project only the latest attempt per task, never the
// child transcript, paths, workspace, error or executor identity.
async function readSteps(runId: string, sourceId: string, squadId: string) {
  const [events, children] = await Promise.all([
    listVisibleExecutionRunEvents(runId),
    listAgentTeamChildRuns(sourceId),
  ])
  const steps = new Map(squadRunSteps(events).map((step) => [step.id, step]))
  const newest = new Map<string, (typeof children)[number]>()
  for (const child of children) {
    if (child.runId !== sourceId || child.teamId !== squadId) continue
    const prior = newest.get(child.taskId)
    if (prior && prior.attempt > child.attempt) continue
    newest.set(child.taskId, child)
  }
  const tasks = useAgentTeamStore.getState().tasks
  for (const [id, child] of newest) {
    const task = tasks[id]
    const status =
      child.status === "completed" || child.status === "failed"
        ? child.status
        : child.status === "cancelled" || child.status === "terminated"
          ? "skipped"
          : "running"
    steps.set(id, {
      id,
      label: (task?.teamId === squadId && task.title.trim()) || steps.get(id)?.label || id,
      status,
      startedAt: child.startedAt ?? child.createdAt,
      ...(status !== "running" ? { endedAt: child.completedAt ?? child.updatedAt } : {}),
    })
  }
  return Array.from(steps.values(), (step) => ({ ...step, label: displayText(step.label) }))
}

/**
 * The Host retains execution and persistence. The child gets one initial
 * transcript then only the changed suffix from each native stream commit.
 * Squad turns can keep running without chat commits, so follow their journals
 * separately, stopping at the terminal event or when the card leaves the pane.
 */
export function createWorkflowStream({ sessionId, squadId, store, send, leaseKey }: StreamOptions) {
  let seq = 0
  let previous: SessionChatSlice | undefined
  let turnId: string | undefined
  let closed = false
  const watchers = new Map<
    string,
    { snapshot?: WorkflowSquad; timer?: ReturnType<typeof setTimeout> }
  >()
  async function readSquad(runId: string): Promise<WorkflowSquad | undefined> {
    if (!squadId || !watchers.has(runId)) return
    const run = await getExecutionRun(runId)
    if (
      !run ||
      run.id !== runId ||
      run.kind !== "team" ||
      run.sessionId !== sessionId ||
      runId !== "execution:team:" + run.sourceId
    )
      return
    const team = await getAgentTeamRun(run.sourceId)
    const constraints = team?.executionConstraints
    if (team?.teamId !== squadId || !constraints || !("workflowWorkspace" in constraints)) return
    const ref = constraints.workflowWorkspace as
      Partial<{ sessionId: string; squadId: string; key: string }> | undefined
    if (!ref || ref.squadId !== squadId || ref.sessionId !== sessionId) return
    const steps = await readSteps(runId, run.sourceId, squadId)
    // The roster's latest answer can belong to a different run. Only project
    // this run's terminal report while its original lease is still attached.
    const report =
      ref.key === leaseKey && run.status === "completed"
        ? (await readSquadRunReport(run.sourceId)).text
        : undefined
    return {
      kind: "squad",
      runId,
      sessionId,
      squadId,
      status: run.status,
      steps,
      ...(report ? { report: displayText(report) } : {}),
      allowedActions:
        ref.key === leaseKey && !isTerminalRunStatus(run.status)
          ? actions.filter((action) => run.latestSnapshot?.allowedActions.includes(action))
          : [],
    }
  }
  function follow(runId: string) {
    if (watchers.has(runId)) return
    const watcher: NonNullable<ReturnType<typeof watchers.get>> = {}
    watchers.set(runId, watcher)
    function schedule(delay: number) {
      if (closed || watchers.get(runId) !== watcher) return
      watcher.timer = setTimeout(() => void refresh(), delay)
      watcher.timer.unref?.()
    }
    async function refresh() {
      let next: WorkflowSquad | undefined
      try {
        next = await readSquad(runId)
      } catch {
        // A busy journal is not evidence the run has disappeared. Controls
        // always revalidate against the journal, including during this delay.
        schedule(1000)
        return
      }
      if (closed || watchers.get(runId) !== watcher) return
      if (next && JSON.stringify(watcher.snapshot) !== JSON.stringify(next)) {
        watcher.snapshot = next
        send(next)
      }
      if (next && !isTerminalRunStatus(next.status)) schedule(500)
    }
    void refresh()
  }
  function publish() {
    const slice = store.getState().sessions[sessionId]
    if (!slice || closed) return
    if (
      previous?.messages === slice.messages &&
      previous.status === slice.status &&
      previous.errorMessage === slice.errorMessage &&
      previous.activeTurnMessageId === slice.activeTurnMessageId
    )
      return
    let from = 0
    while (from < slice.messages.length && previous?.messages[from] === slice.messages[from]) from++
    const { messages, status, errorMessage, runTiming } = slice
    turnId =
      status === "streaming" || status === "awaiting_approval"
        ? (slice.activeTurnMessageId ?? messages.findLast((m) => m.role === "user")?.id)
        : undefined
    previous = slice
    send({
      kind: "transcript",
      sessionId,
      squadId,
      seq: ++seq,
      from,
      messages: messages.slice(from).map(displayMessage),
      status,
      turnId,
      startedAt: runTiming?.startedAt ?? undefined,
      errorMessage: errorMessage ? displayText(errorMessage) : null,
    })
    if (!squadId || closed) return
    const current = new Set<string>()
    for (const message of messages) {
      if (message.role !== "assistant") continue
      for (const part of message.parts as unknown[]) {
        if (isSquadRunPart(part) && part.squadId === squadId) current.add(part.runId)
      }
    }
    for (const [id, w] of watchers) {
      if (!current.has(id)) {
        clearTimeout(w.timer)
        watchers.delete(id)
      }
    }
    for (const id of current) follow(id)
  }
  publish()
  const unsubscribe = store.subscribe(publish)
  return {
    get turnId() {
      return turnId
    },
    async control(runId: string, action: WorkflowControl): Promise<RunControlOutcome> {
      if (!watchers.get(runId)?.snapshot?.allowedActions.includes(action))
        return { accepted: false, reason: "action_unavailable" }
      const fresh = await readSquad(runId)
      if (closed || !watchers.has(runId) || !fresh?.allowedActions.includes(action))
        return { accepted: false, reason: "action_unavailable" }
      return dispatchRunControl({
        runId,
        action,
        surface: "workflow-chat",
        hostProfile: "headless",
      })
    },
    close() {
      closed = true
      unsubscribe()
      for (const w of watchers.values()) clearTimeout(w.timer)
      watchers.clear()
    },
  }
}
