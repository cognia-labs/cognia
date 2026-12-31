/**
 * Renderer-side executor for the `dispatch_agent` host tool.
 *
 * Called from `lib/plugin/bridge/agent-tool-dispatch.ts:handlePluginToolExec` when a
 * `plugin_tool_exec` event names `dispatch_agent`. It runs in the RENDERER —
 * exactly where `dispatchSubagent` lives — so it sidesteps the missing
 * sidecar→renderer orchestration proxy (Thread D4) by riding the existing
 * plugin-tool wire.
 *
 * Responsibilities:
 *  - parse the call (single / parallel / background / collect / resume),
 *  - resolve the CALLER's nesting context (via `dispatch-run`),
 *  - drive the fan-out policy over `startDispatchRun` (which owns the per-run
 *    lifecycle: records, retries, journaling, cancellation).
 *
 * Returns the plain-text tool result the model reads (never throws).
 */

import {
  collectWithTimeout,
  parseDispatchAgentArgs,
  renderCollectPending,
} from "./dispatch-agent-tool"
import { runDispatchFanout } from "./dispatch-core"
import { clearResolvedPermissionCeiling, getDispatchContext } from "./dispatch-context-registry"
import {
  collectRendererBackgroundResult,
  getRendererBackgroundRunMeta,
} from "@/lib/background-tasks/renderer-subagent-registry"
import type { BackgroundTaskStartMeta } from "@/lib/background-tasks/registry-core"
import { cancelSubagentRun } from "./cancel-subagent"
import { getSubagentCancellationOwner } from "./subagent-cancel-registry"
import { renderDispatchOutcomeForModel } from "./dispatch-error"
import { resolveCaller, startDispatchRun, DEFAULT_NESTING_MAX_DEPTH } from "./dispatch-run"
import { forgetContextSessionState } from "@/lib/ai/agent/execution/contributions/context-session-state"
import { preparePersonalDerivedHistory } from "@/lib/execution/personal-visibility"
import { getExecutionBroker } from "@/lib/execution/broker"
import { childJobExecutionRunId } from "@/lib/execution/launch-child-run"
import { resolveRootSessionId } from "@/lib/ai/agent/team/root-session"
import { activeDirectChatExecutionRunId } from "@/lib/execution/direct-chat-run"
import { activeToolExecutionRunId } from "@/lib/execution/acting-authority"
import { getExecutionRun } from "@/lib/db/execution-runs"
import type { ExecutionRun } from "@cognia/plugin-contract/types/execution/run"

export { DEFAULT_NESTING_MAX_DEPTH }

export interface DispatchAgentToolRequest {
  sessionId: string
  executionRunId?: string
  args: Record<string, unknown>
}

async function visibleDispatchText(
  req: Pick<DispatchAgentToolRequest, "sessionId" | "executionRunId">,
  text: string,
  runIds: readonly string[]
): Promise<string> {
  const history = await preparePersonalDerivedHistory(
    req.sessionId,
    [{ id: `dispatch:${runIds.join(":")}`, role: "assistant", content: text }],
    { runIds: runIds.map(childJobExecutionRunId), executionRunId: req.executionRunId }
  )
  return history.messages[0].content
}

const MAX_OWNERSHIP_WALK = 64

async function resolveExecutionTreeRoot(
  execRunId: string
): Promise<{ rootRunId: string; rootSessionId?: string; persisted: boolean }> {
  let current: ExecutionRun | undefined
  try {
    current = await getExecutionRun(execRunId)
  } catch {
    current = undefined
  }
  if (!current) return { rootRunId: execRunId, persisted: false }
  if (current.actingIdentity?.rootRunId) {
    const rootId = current.actingIdentity.rootRunId
    if (rootId === current.id) {
      return {
        rootRunId: rootId,
        ...(current.sessionId ? { rootSessionId: resolveRootSessionId(current.sessionId) } : {}),
        persisted: true,
      }
    }
    const rootRow = await getExecutionRun(rootId).catch(() => undefined)
    const sess = rootRow?.sessionId ?? current.sessionId
    return {
      rootRunId: rootId,
      ...(sess ? { rootSessionId: resolveRootSessionId(sess) } : {}),
      persisted: true,
    }
  }
  const seen = new Set<string>([current.id])
  let top = current
  let parentId = current.parentRunId
  while (parentId && !seen.has(parentId) && seen.size < MAX_OWNERSHIP_WALK) {
    seen.add(parentId)
    const parent = await getExecutionRun(parentId).catch(() => undefined)
    if (!parent) break
    top = parent
    if (parent.actingIdentity?.rootRunId) {
      const rootId = parent.actingIdentity.rootRunId
      const rootRow =
        rootId === parent.id ? parent : await getExecutionRun(rootId).catch(() => undefined)
      const sess = rootRow?.sessionId ?? parent.sessionId ?? current.sessionId
      return {
        rootRunId: rootId,
        ...(sess ? { rootSessionId: resolveRootSessionId(sess) } : {}),
        persisted: true,
      }
    }
    parentId = parent.parentRunId
  }
  const sess = top.sessionId ?? current.sessionId
  return {
    rootRunId: top.id,
    ...(sess ? { rootSessionId: resolveRootSessionId(sess) } : {}),
    persisted: true,
  }
}

/**
 * Execution-tree & root-session ownership fence for model-facing `dispatch_agent`
 * `cancel`, `collect`, and `resume` calls.
 *
 * Mirrors the CLI's root-session owner fence while anchoring to Host-held
 * `executionRuns` roots whenever persisted rows exist so an unrelated session
 * or execution tree cannot cancel, consume, or resume another tree's subagents.
 */
async function isDispatchRunOwnedByCaller(
  req: Pick<DispatchAgentToolRequest, "sessionId" | "executionRunId">,
  runId: string,
  hint?: {
    meta?: BackgroundTaskStartMeta
    record?: import("@/lib/db/background-tasks").BackgroundTaskJournalRow
  }
): Promise<boolean> {
  // Explicit empty string means an unverified correlated IPC request: fail closed.
  if (req.executionRunId === "") return false

  const callerCtx = getDispatchContext(req.sessionId)
  const fallbackCallerRootSession = resolveRootSessionId(req.sessionId)
  const callerExecRunId =
    req.executionRunId ??
    (callerCtx?.selfRunId ? childJobExecutionRunId(callerCtx.selfRunId) : undefined) ??
    activeDirectChatExecutionRunId(req.sessionId) ??
    activeToolExecutionRunId(req.sessionId)
  const callerTree = callerExecRunId ? await resolveExecutionTreeRoot(callerExecRunId) : undefined
  const callerRootSessionId = callerTree?.rootSessionId ?? fallbackCallerRootSession

  const targetExecRun = await getExecutionRun(childJobExecutionRunId(runId)).catch(() => undefined)
  const meta = hint?.meta ?? getRendererBackgroundRunMeta(runId)
  const cancelOwner = getSubagentCancellationOwner(runId)
  let record = hint?.record
  if (!record && !meta && !cancelOwner && !targetExecRun) {
    try {
      const { getBackgroundTaskRecord } = await import("@/lib/db/background-tasks")
      record = await getBackgroundTaskRecord(runId)
    } catch {
      record = undefined
    }
  }

  const targetParentExecRunId =
    meta?.parentExecutionRunId ??
    cancelOwner?.parentExecutionRunId ??
    record?.parentExecutionRunId ??
    (record?.recovery as { parentExecutionRunId?: string } | undefined)?.parentExecutionRunId

  const targetTree = targetExecRun
    ? await resolveExecutionTreeRoot(targetExecRun.id)
    : targetParentExecRunId
      ? await resolveExecutionTreeRoot(targetParentExecRunId)
      : undefined

  const rawTargetSession =
    targetTree?.rootSessionId ??
    targetExecRun?.sessionId ??
    meta?.rootSessionId ??
    meta?.sessionId ??
    cancelOwner?.rootSessionId ??
    cancelOwner?.sessionId ??
    record?.rootSessionId ??
    record?.sessionId
  const targetRootSessionId = rawTargetSession ? resolveRootSessionId(rawTargetSession) : undefined

  if (!targetTree && !targetRootSessionId) return false

  // Same execution tree (including nested parent/child/grandchild): allowed.
  if (callerTree && targetTree && callerTree.rootRunId === targetTree.rootRunId) return true

  // Different persisted execution trees with no shared session ownership: refused.
  if (!targetRootSessionId) return false
  if (callerRootSessionId !== targetRootSessionId) return false

  // If both sides carry distinct persisted roots whose sessionIds don't match
  // (or target's persisted tree has no sessionId), reject.
  if (
    callerTree?.persisted &&
    targetTree?.persisted &&
    (!callerTree.rootSessionId || !targetTree.rootSessionId)
  ) {
    return false
  }
  return true
}

/**
 * Await one or more background runs, optionally bounded by a wait window.
 * Runs are awaited concurrently and reported in the order the model listed
 * them. A run that is still in flight when the window closes is reported as
 * pending rather than blocking the rest.
 */
async function collectDispatchRuns(
  req: Pick<DispatchAgentToolRequest, "sessionId" | "executionRunId">,
  runIds: string[],
  timeoutMs: number | undefined
) {
  const startedAt = Date.now()
  const broker = getExecutionBroker()
  const parts = await Promise.all(
    runIds.map(async (runId) => {
      const outcome = await broker.waitFor(
        req.sessionId,
        () =>
          collectWithTimeout(
            () =>
              collectRendererBackgroundResult(runId, {
                authorize: (target) => isDispatchRunOwnedByCaller(req, runId, target),
              }),
            timeoutMs
          ),
        // A bounded wait is a look: the agent would keep the place after it.
        timeoutMs === undefined ? runId : undefined
      )
      if (!outcome.settled) return renderCollectPending(runId, Date.now() - startedAt)
      if (!outcome.value) return `No background run "${runId}" found.`
      return renderDispatchOutcomeForModel(runId, outcome.value)
    })
  )
  return parts.join("\n\n---\n\n")
}

/** Stop running background runs owned by this caller. */
async function cancelDispatchRuns(
  req: Pick<DispatchAgentToolRequest, "sessionId" | "executionRunId">,
  runIds: string[]
): Promise<string> {
  const results = await Promise.all(
    runIds.map(async (runId) => {
      const owned = await isDispatchRunOwnedByCaller(req, runId)
      if (!owned) {
        return `Could not cancel background run "${runId}" (not running, or cancellation could not be persisted).`
      }
      const cancelled = await cancelSubagentRun(runId, {
        backgrounded: true,
        reason: "Cancelled by the dispatching agent.",
      })
      return cancelled
        ? `Cancelled run "${runId}". Any partial output it produced can still be collected.`
        : `Could not cancel background run "${runId}" (not running, or cancellation could not be persisted).`
    })
  )
  return results.join("\n")
}

export async function runDispatchAgentTool(req: DispatchAgentToolRequest): Promise<string> {
  const parsed = parseDispatchAgentArgs(req.args)
  if (parsed.mode === "error") return parsed.message

  if (parsed.mode === "cancel") return cancelDispatchRuns(req, parsed.runIds)

  if (parsed.mode === "collect")
    return visibleDispatchText(
      req,
      await collectDispatchRuns(req, parsed.runIds, parsed.timeoutMs),
      parsed.runIds
    )

  if (parsed.mode === "resume") {
    return resumeDispatchRun(req, parsed)
  }

  const caller = await resolveCaller(req.sessionId)

  // Fan-out policy via the shared core (unified with the CLI handler so the two
  // can't drift). `0` (unset) keeps the fully-parallel behaviour; under a token
  // budget each child reserves on the run tree's ledger, so siblings without a
  // cap of their own wait for each other there.
  const width = caller.maxConcurrent > 0 ? caller.maxConcurrent : Infinity
  const sourceRunIds: string[] = []
  const outcomes = await runDispatchFanout({
    dispatches: parsed.dispatches,
    width,
    // `startDispatchRun` collapses per-run errors into the result text itself,
    // so every outcome is surfaced as `ok` text.
    runOne: async (d, label) => {
      const { runId, text } = await startDispatchRun({
        subagentId: d.subagentId,
        prompt: d.prompt,
        toolsEnabled: d.toolsEnabled,
        background: d.background,
        parentSessionId: req.sessionId,
        ...(req.executionRunId !== undefined ? { executionRunId: req.executionRunId } : {}),
        caller,
        label,
        ...(d.model ? { model: d.model } : {}),
        ...(d.skillIds ? { skillIds: d.skillIds } : {}),
        ...(d.inputFiles ? { inputFiles: d.inputFiles } : {}),
      })
      sourceRunIds.push(runId)
      return { text, ok: true }
    },
  })
  return visibleDispatchText(req, outcomes.map((o) => o.text).join("\n\n---\n\n"), sourceRunIds)
}

/**
 * Continue a FINISHED run with a follow-up prompt. The prior prompt + outcome
 * (all the ephemeral session leaves behind) are re-framed as context and the
 * same subagent is re-dispatched. Never throws — guards collapse into a
 * readable tool result.
 */
async function resumeDispatchRun(
  req: Pick<DispatchAgentToolRequest, "sessionId" | "executionRunId">,
  parsed: {
    runId: string
    prompt: string
    toolsEnabled?: boolean
    background: boolean
    model?: string
  }
): Promise<string> {
  const { sessionId } = req
  const [{ getBackgroundTaskRecord }, { frameResumePrompt }, { getDispatchableSubagentDef }] =
    await Promise.all([
      import("@/lib/db/background-tasks"),
      import("@/lib/background-tasks/completion-delivery"),
      import("@/lib/agent/builtin-catalog/projection"),
    ])

  let record: Awaited<ReturnType<typeof getBackgroundTaskRecord>>
  try {
    record = await getBackgroundTaskRecord(parsed.runId)
  } catch {
    record = undefined
  }
  if (!record || record.host !== "renderer" || record.kind !== "subagent") {
    return `No background run "${parsed.runId}" found.`
  }
  if (!(await isDispatchRunOwnedByCaller(req, parsed.runId, { record }))) {
    return `No background run "${parsed.runId}" found.`
  }
  if (record.status === "running") {
    return `Run "${parsed.runId}" is still running — collect it with dispatch_agent({collect:"${parsed.runId}"}) or wait for it to finish.`
  }
  if (!getDispatchableSubagentDef(record.subagentId)) {
    return `Cannot resume run "${parsed.runId}" — subagent "${record.subagentId}" is no longer available.`
  }

  const caller = await resolveCaller(sessionId)
  const priorContext = await visibleDispatchText(
    req,
    frameResumePrompt(
      {
        prompt: record.prompt,
        outcome: record.resultText ?? record.error ?? "(no output recorded)",
      },
      ""
    ),
    [record.runId]
  )
  const framedPrompt = `${priorContext}\n\n${parsed.prompt}`
  const { runId, text, error } = await startDispatchRun({
    subagentId: record.subagentId,
    prompt: framedPrompt,
    toolsEnabled: parsed.toolsEnabled ?? record.toolsEnabled ?? true,
    background: parsed.background,
    parentSessionId: sessionId,
    ...(req.executionRunId !== undefined ? { executionRunId: req.executionRunId } : {}),
    caller,
    label: `${record.subagentId} (resumed)`,
    resumeOfRunId: record.runId,
    ...(parsed.model ? { model: parsed.model } : {}),
  })
  // Link the original row to its continuation, but only to one that began: a
  // linked row is never offered for recovery again.
  if (error === undefined) {
    try {
      const { updateBackgroundTaskRecord } = await import("@/lib/db/background-tasks")
      await updateBackgroundTaskRecord(record.runId, { resumedByRunId: runId })
    } catch {
      // Journal bookkeeping only.
    }
  }
  return visibleDispatchText(req, text, [runId])
}

/**
 * Drop ALL per-session dispatch state at chat session teardown: what the
 * modules' context contributions left (the knowledge scope among it) AND the
 * resolved permission ceiling. `resolveSendOptions`
 * deposits a ceiling under the chat session id on every send (not just dispatch
 * turns), so it leaks one entry per distinct session
 * id for the renderer's lifetime unless cleared here. Subagent/team sessions are
 * ephemeral and clear their own ceiling in their executor `finally`; only the
 * long-lived chat session needs this teardown hook.
 */
export function releaseDispatchStateForSession(sessionId: string): void {
  forgetContextSessionState(sessionId)
  clearResolvedPermissionCeiling(sessionId)
}
