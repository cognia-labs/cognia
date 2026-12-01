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

import type { Experimental_RealtimeModelV4ToolDefinition as RealtimeToolDefinition } from "@ai-sdk/provider"
import type { ChatSession } from "@cognia/agent-config-types"

import { dispatchComposerAppend, type ComposerAppendDetail } from "@/lib/chat/composer-append"
import { listExecutionRuns, runEventJournal, semanticRunEvent } from "@/lib/db/execution-runs"
import { getSession } from "@/lib/db/sessions"
import {
  acceptDelegation,
  type AcceptDelegationInput,
  type AcceptDelegationResult,
} from "@/lib/execution/delegation"
import type { ExecutionRun } from "@/types/execution/run"

import { screenLiveVoiceText } from "./reducer"

export const VOICE_DELEGATION_TOOL_NAME = "delegate_to_assistant"

export const VOICE_DELEGATION_TOOL_DEFINITION: RealtimeToolDefinition = {
  type: "function",
  name: VOICE_DELEGATION_TOOL_NAME,
  description:
    "Hand off a complex, multi-step, file-editing, web-research, or long-running task to the main chat assistant. Returns a durable Run ID that continues running in this chat even after the voice call ends.",
  parameters: {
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

export interface LiveVoiceDelegationRecord {
  runId: string
  delegationId: string
  sessionId: string
  summary: string
  status: ExecutionRun["status"]
  createdAt: number
  /** False when an equal delegation in this call already existed (deduplicated). */
  created: boolean
  /** True when the bound chat composer claimed and submitted the delegated turn. */
  dispatchedToChat: boolean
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
  listExecutionRuns: typeof listExecutionRuns
  cancelRun(runId: string, now: number): Promise<void>
}

const defaultDeps: VoiceDelegationDeps = {
  getSession,
  acceptDelegation,
  dispatchComposerAppend,
  listExecutionRuns,
  cancelRun: async (runId, now) => {
    await runEventJournal.append(
      runId,
      semanticRunEvent(
        "run.cancelled",
        { reason: "cancelled_from_live_voice" },
        { ts: now, sourceEventId: `${runId}:voice-cancel` }
      )
    )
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
    dispatchedToChat = deps.dispatchComposerAppend({
      sessionId,
      text: screenedTask,
      ...(input.files?.length ? { files: input.files } : {}),
      submit: true,
    })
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
    onAbortSessionStream?: () => void
    now?: () => number
    deps?: Partial<Pick<VoiceDelegationDeps, "cancelRun">>
  }
): Promise<void> {
  const cancelRun = options?.deps?.cancelRun ?? defaultDeps.cancelRun
  const now = (options?.now ?? Date.now)()
  await cancelRun(runId, now)
  options?.onAbortSessionStream?.()
}

/** Query durable delegation runs owned by a chat session (survives call hang-up & reload). */
export async function listSessionVoiceDelegations(
  sessionId: string,
  deps?: Partial<Pick<VoiceDelegationDeps, "listExecutionRuns">>
): Promise<LiveVoiceDelegationRecord[]> {
  const list = deps?.listExecutionRuns ?? defaultDeps.listExecutionRuns
  const runs = await list({ sessionId, kinds: ["delegation"], limit: 10 })
  return runs.map((run) => ({
    runId: run.id,
    delegationId: run.sourceId,
    sessionId: run.sessionId ?? sessionId,
    summary: run.title,
    status: run.status,
    createdAt: run.startedAt,
    created: false,
    dispatchedToChat: true,
  }))
}
