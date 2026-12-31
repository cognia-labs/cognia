/**
 * Durable, idempotent Live Voice -> Chat Assistant delegation (PG2).
 *
 * Bridges a voice request directly onto Cognia's canonical `ExecutionRun`
 * (`kind: "delegation"`, `lib/execution/delegation.ts`) and the bound chat
 * pane's real composer submit path (`lib/chat/composer-append.ts`):
 *
 * - **Idempotent**: repeating the same spoken request or reconnecting mid-call
 *   produces the same deterministic `delegationId`. `acceptDelegation` returns
 *   `created: false`, so the real chat turn is dispatched at most once.
 * - **Survives hang-up**: ending Live Voice never cancels delegated runs. Only
 *   an explicit user cancellation calls `cancelVoiceDelegation(runId)`.
 * - **Visible in the bound chat**: carries a stable `runId` that appears in
 *   Agent Runs, binds IM connectors automatically via `acceptDelegation`, and
 *   runs through the real chat assistant with approvals, progress, and artifacts.
 */

import type { ChatSession } from "@cognia/agent-config-types"

import { dispatchComposerAppend, type ComposerAppendDetail } from "@/lib/chat/composer-append"
import {
  listChildExecutionRuns,
  listExecutionRuns,
  runEventJournal,
  semanticRunEvent,
} from "@/lib/db/execution-runs"
import { getSession } from "@/lib/db/sessions"
import {
  acceptDelegation,
  settleDelegation,
  type AcceptDelegationInput,
  type AcceptDelegationResult,
} from "@/lib/execution/delegation"
import {
  cancelDirectChatSession,
  clearPendingDelegationParent,
  registerPendingDelegationParent,
} from "@/lib/execution/direct-chat-run"
import { isTerminalRunStatus, type ExecutionRun } from "@cognia/plugin-contract/types/execution/run"

import { screenLiveVoiceText } from "./reducer"
import type { PluginToolEntry } from "./tools"

export const VOICE_DELEGATION_TOOL_NAME = "delegate_to_assistant"
export const VOICE_DELEGATION_STATUS_TOOL_NAME = "get_delegation_status"

/** The owner named for the tools the call itself provides. */
const LIVE_VOICE_TOOL_OWNER = "cognia-live-voice"

export const VOICE_DELEGATION_TOOL: PluginToolEntry = {
  name: VOICE_DELEGATION_TOOL_NAME,
  pluginId: LIVE_VOICE_TOOL_OWNER,
  access: "write",
  description:
    "Hand off a complex, multi-step, file-editing, web-research, or long-running task to the main chat assistant. Returns a durable Run ID that continues running in this chat even after the voice call ends.",
  jsonSchema: {
    type: "object",
    properties: {
      task: {
        type: "string",
        description: "Clear, self-contained description of the task to execute in the bound chat.",
      },
    },
    required: ["task"],
  },
}

export const VOICE_DELEGATION_STATUS_TOOL: PluginToolEntry = {
  name: VOICE_DELEGATION_STATUS_TOOL_NAME,
  pluginId: LIVE_VOICE_TOOL_OWNER,
  access: "read",
  description:
    "Check the current progress, approval waits, Run ID, and result summary of durable delegated tasks in this chat session.",
  jsonSchema: {
    type: "object",
    properties: {
      runId: {
        type: "string",
        description:
          "Optional specific Run ID to check; omit to list recent delegations in this chat.",
      },
    },
  },
}

export interface LiveVoiceDelegationRecord {
  runId: string
  delegationId: string
  sessionId: string
  summary: string
  status: ExecutionRun["status"]
  createdAt: number
  /** False when an equal delegation in this call already existed (deduplicated). */
  created: boolean
  /** True when the bound chat composer claimed or staged the delegated turn. */
  dispatchedToChat: boolean
  /** Number of pending approval/handoff interrupts blocking this delegation or its children. */
  pendingApprovals?: number
  /** Latest projected progress or outcome detail from the delegation or its child run. */
  latestDetail?: string
  /** Most recent child `agent-turn` run id adopted under this delegation. */
  childRunId?: string
}

export interface SubmitVoiceDelegationInput {
  sessionId?: string
  callId: string
  task: string
  files?: readonly File[]
  /** Optional explicit idempotency key; defaults to deterministic hash of session+call+task. */
  delegationId?: string
  /** Optional callback to create a real chat session when delegating from a blank chat. */
  ensureSession?: () => Promise<string | undefined>
  now?: () => number
  deps?: Partial<VoiceDelegationDeps>
}

export interface VoiceDelegationDeps {
  getSession(sessionId: string): Promise<ChatSession | undefined>
  acceptDelegation(input: AcceptDelegationInput): Promise<AcceptDelegationResult>
  dispatchComposerAppend(detail: ComposerAppendDetail): boolean
  /**
   * Fallback when no composer for `sessionId` is mounted yet (e.g. blank chat
   * just created a new session and React has not re-rendered `ComposerAppendBridge`).
   */
  stageComposerIntent(input: {
    sessionId: string
    candidateId: string
    prompt: string
    files?: readonly File[]
  }): Promise<boolean>
  registerPendingDelegationParent(sessionId: string, parentRunId: string): void
  clearPendingDelegationParent(sessionId: string, parentRunId?: string): void
  cancelDirectChatSession(sessionId: string): Promise<boolean>
  listExecutionRuns: typeof listExecutionRuns
  listChildExecutionRuns: typeof listChildExecutionRuns
  countPendingInterrupts(runIds: readonly string[]): Promise<number>
  cancelRun(runId: string, now: number): Promise<void>
}

async function fileToBase64Image(file: File): Promise<{ data: string; mimeType: string } | null> {
  if (!file.type.startsWith("image/")) return null
  try {
    if (typeof FileReader !== "undefined") {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "")
        reader.onerror = () => reject(reader.error ?? new Error("Failed to read file"))
        reader.readAsDataURL(file)
      })
      const comma = dataUrl.indexOf(",")
      if (comma > 0) {
        return { data: dataUrl.slice(comma + 1), mimeType: file.type }
      }
    }
  } catch {
    return null
  }
  return null
}

async function defaultStageComposerIntent(input: {
  sessionId: string
  candidateId: string
  prompt: string
  files?: readonly File[]
}): Promise<boolean> {
  try {
    const { useComposerIntentStore } = await import("@/stores/chat/composer-intent-store")
    const images: Array<{ data: string; mimeType: string }> = []
    for (const file of input.files ?? []) {
      const encoded = await fileToBase64Image(file)
      if (encoded) images.push(encoded)
    }
    useComposerIntentStore.getState().stage(input.sessionId, {
      candidateId: input.candidateId,
      prompt: input.prompt,
      mode: "append",
      autoSend: true,
      ...(images.length > 0 ? { images } : {}),
    })
    return true
  } catch {
    return false
  }
}

async function defaultCountPendingInterrupts(runIds: readonly string[]): Promise<number> {
  if (runIds.length === 0) return 0
  try {
    const { getDb } = await import("@/lib/db/schema")
    const db = getDb()
    const counts = await Promise.all(
      runIds.map((id) =>
        db.executionRunInterrupts.where("[runId+status]").equals([id, "pending"]).count()
      )
    )
    return counts.reduce((sum, count) => sum + count, 0)
  } catch {
    return 0
  }
}

const defaultDeps: VoiceDelegationDeps = {
  getSession,
  acceptDelegation,
  dispatchComposerAppend,
  stageComposerIntent: defaultStageComposerIntent,
  registerPendingDelegationParent,
  clearPendingDelegationParent,
  cancelDirectChatSession,
  listExecutionRuns,
  listChildExecutionRuns,
  countPendingInterrupts: defaultCountPendingInterrupts,
  cancelRun: async (runId, now) => {
    const children = await listChildExecutionRuns(runId).catch(() => [])
    for (const child of children) {
      if (isTerminalRunStatus(child.status)) continue
      await runEventJournal
        .append(
          child.id,
          semanticRunEvent(
            "run.cancelled",
            { reason: "cancelled_from_live_voice" },
            { ts: now, sourceEventId: `${child.id}:voice-cancel` }
          )
        )
        .catch(() => undefined)
    }
    await settleDelegation({
      runId,
      status: "cancelled",
      summary: "Cancelled from Live Voice",
      now,
    })
  },
}

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, "0")
}

/**
 * Deterministic delegation identity scoped to `(sessionId, callId, normalizedTask)`
 * so repeating the same spoken task or reconnecting mid-call never spawns a duplicate run.
 */
export function buildVoiceDelegationId(sessionId: string, callId: string, task: string): string {
  const normalized = task.trim().toLowerCase().replace(/\s+/g, " ")
  return `voice:${sessionId}:${callId}:${fnv1aHex(normalized)}`
}

function truncateSummary(text: string, maxLength = 96): string {
  const oneLine = text.replace(/\s+/g, " ").trim()
  if (oneLine.length <= maxLength) return oneLine
  return `${oneLine.slice(0, maxLength - 1)}…`
}

/**
 * Create (or reuse) a durable delegation run in the bound chat and dispatch it
 * through the mounted chat composer so it executes with full assistant tools,
 * approvals, and survival after the voice call ends.
 */
export async function submitVoiceDelegation(
  input: SubmitVoiceDelegationInput
): Promise<LiveVoiceDelegationRecord> {
  const deps: VoiceDelegationDeps = { ...defaultDeps, ...input.deps }
  const screenedTask = screenLiveVoiceText(input.task)
  if (!screenedTask) {
    throw new Error("Voice delegation task was empty or rejected by the PII gate")
  }

  const sessionId = input.sessionId ?? (await input.ensureSession?.())
  if (!sessionId) {
    throw new Error("Unable to resolve a chat session for voice delegation")
  }

  const now = (input.now ?? Date.now)()
  const delegationId =
    input.delegationId ?? buildVoiceDelegationId(sessionId, input.callId, screenedTask)
  const summary = truncateSummary(screenedTask)

  let session: ChatSession | undefined
  try {
    session = await deps.getSession(sessionId)
  } catch {
    session = undefined
  }

  const accepted = await deps.acceptDelegation({
    delegationId,
    title: summary,
    sessionId,
    ...(session?.projectId ? { projectId: session.projectId } : {}),
    ...(session ? { session } : {}),
    milestones: [{ id: "execute", title: summary }],
    now,
  })

  let dispatchedToChat = false
  if (accepted.created) {
    deps.registerPendingDelegationParent(sessionId, accepted.runId)
    dispatchedToChat = deps.dispatchComposerAppend({
      sessionId,
      text: screenedTask,
      ...(input.files?.length ? { files: input.files } : {}),
      submit: true,
    })
    if (!dispatchedToChat) {
      // Blank-chat / unmounted-pane fallback: stage an auto-send composer intent
      // so the composer submits the turn as soon as it mounts for `sessionId`.
      dispatchedToChat = await deps.stageComposerIntent({
        sessionId,
        candidateId: delegationId,
        prompt: screenedTask,
        files: input.files,
      })
    }
    if (!dispatchedToChat) {
      deps.clearPendingDelegationParent(sessionId, accepted.runId)
    }
  }

  return {
    runId: accepted.runId,
    delegationId,
    sessionId,
    summary,
    status: "running",
    createdAt: now,
    created: accepted.created,
    dispatchedToChat,
  }
}

/**
 * Explicitly cancel a delegated run. Kept completely separate from hanging up
 * Live Voice so ending a call never aborts background assistant work.
 */
export async function cancelVoiceDelegation(
  runId: string,
  options?: {
    sessionId?: string
    onAbortSessionStream?: () => void
    now?: () => number
    deps?: Partial<
      Pick<
        VoiceDelegationDeps,
        "cancelRun" | "clearPendingDelegationParent" | "cancelDirectChatSession"
      >
    >
  }
): Promise<void> {
  const cancelRun = options?.deps?.cancelRun ?? defaultDeps.cancelRun
  const clearPending =
    options?.deps?.clearPendingDelegationParent ?? defaultDeps.clearPendingDelegationParent
  const cancelSession =
    options?.deps?.cancelDirectChatSession ?? defaultDeps.cancelDirectChatSession
  if (options?.sessionId) {
    clearPending(options.sessionId, runId)
  }
  const now = (options?.now ?? Date.now)()
  await cancelRun(runId, now)
  if (options?.sessionId) {
    await cancelSession(options.sessionId).catch(() => false)
  }
  options?.onAbortSessionStream?.()
}

function summarizeRunDetail(
  run: ExecutionRun,
  children: readonly ExecutionRun[]
): string | undefined {
  const parentSummary = run.latestSnapshot?.summary?.trim()
  if (parentSummary) return parentSummary
  const latestChild = children[0]
  if (!latestChild) return undefined
  const snapshot = latestChild.latestSnapshot
  const detail =
    snapshot?.summary?.trim() ||
    snapshot?.pendingInterrupt?.title?.trim() ||
    snapshot?.waitingReason?.trim() ||
    snapshot?.activeSteps.at(-1)?.title?.trim() ||
    snapshot?.recentSteps.at(-1)?.title?.trim()
  return detail || undefined
}

/** Query durable delegation runs owned by a chat session (survives call hang-up & reload). */
export async function listSessionVoiceDelegations(
  sessionId: string,
  deps?: Partial<
    Pick<
      VoiceDelegationDeps,
      "listExecutionRuns" | "listChildExecutionRuns" | "countPendingInterrupts"
    >
  >
): Promise<LiveVoiceDelegationRecord[]> {
  const list = deps?.listExecutionRuns ?? defaultDeps.listExecutionRuns
  const listChildren = deps?.listChildExecutionRuns ?? defaultDeps.listChildExecutionRuns
  const countInterrupts = deps?.countPendingInterrupts ?? defaultDeps.countPendingInterrupts
  const runs = await list({ sessionId, kinds: ["delegation"], limit: 10 })
  return Promise.all(
    runs.map(async (run) => {
      const children = await listChildren(run.id).catch(() => [])
      const pendingApprovals = await countInterrupts([
        run.id,
        ...children.map((child) => child.id),
      ]).catch(() => 0)
      const childWaiting = children.some((child) => child.status === "waiting")
      const effectiveStatus: ExecutionRun["status"] =
        !isTerminalRunStatus(run.status) && (pendingApprovals > 0 || childWaiting)
          ? "waiting"
          : run.status
      const latestDetail = summarizeRunDetail(run, children)
      return {
        runId: run.id,
        delegationId: run.sourceId,
        sessionId: run.sessionId ?? sessionId,
        summary: run.title,
        status: effectiveStatus,
        createdAt: run.startedAt,
        created: false,
        dispatchedToChat: true,
        ...(pendingApprovals > 0 ? { pendingApprovals } : {}),
        ...(latestDetail ? { latestDetail } : {}),
        ...(children[0] ? { childRunId: children[0].id } : {}),
      }
    })
  )
}
