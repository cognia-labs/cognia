/**
 * Core type definitions shared across host session lifecycle, command routing, and emitters.
 */

import type { AgentMessageOrigin } from "@cognia/agent-contracts/message-origin"
import type { SendOptions, Prompt } from "../../shared/wire/inbound.ts"
import type {
  AgentExtensionReloadOptions,
  AgentExtensionReloadResult,
} from "@cognia/agent-contracts/session-operations"

/** Host logger callback. */
export type Log = (level: "info" | "warn" | "error", message: string) => void
/** Outbound wire frame sent from the sidecar host to the parent transport. */
export type Frame = { type: string; sessionId?: string; turnId?: string; [key: string]: unknown }
/** Callback that writes a single outbound wire frame. */
export type Emit = (frame: Frame) => void
/** Normalized result union returned by host control handlers. */
export type Outcome = { ok: true; result: unknown } | { ok: false; error: string }
/**
 * The turn a loop is serving, stamped onto every event it emits. One ref per
 * loop: `routeSendIntoLiveLoop` advances it for each later send pushed into
 * the same loop, and a replacement loop gets its own, so a superseded loop's
 * late events keep the identity of the turn that produced them.
 */
export interface TurnRef {
  id?: string
  /**
   * The send's `execution.identity` (run, attempt, parent run), copied as it
   * arrived. Per turn, like `id`: a retained loop that stamped its first send's
   * identity filed every later turn's events under the first run and attempt.
   * Absent only on a bare `{ id }` ref, which keeps the emitter's own identity.
   */
  identity?: { runId?: string; attemptId?: string; parentRunId?: string }
}
/** The host consumes capabilities, while each rail owns its complete session. */
export interface HostSession {
  fencePersonalEgress?(excludedToolUseIds?: readonly string[]): Promise<void>
  reloadExtensions?(options?: AgentExtensionReloadOptions): Promise<AgentExtensionReloadResult>
  sdkSessionId?: string
  multiTurn?: boolean
  /** Resolves after the runtime loop and its owned processes are disposed. */
  closed?: Promise<void>
  runtimeAdapterId?: string
  turnRef?: TurnRef
  /** Prompt admitted but possibly still waiting for the runtime's input consumer. */
  turnPending?: boolean
  sendOptions?: SendOptions
  modeTransition?: Promise<Outcome>
  q?: {
    active?: unknown
    closed?: boolean
    interrupt?(): unknown
    close?(): void
    setModel?(model: string): unknown
    setPermissionMode?(mode: string): unknown
  }
  /**
   * Hand the runtime a user message. `meta` replaces the provenance the
   * session's current turn declared (the Claude runtime honors it; a derived
   * steer passes `{}` so it is never attributed to the person).
   */
  pushUserMessage?(
    prompt: Prompt,
    priority?: string,
    meta?: { origin?: AgentMessageOrigin; isSynthetic?: boolean; clientComposed?: boolean }
  ): unknown
  setNextTurnLedger?(ledger: unknown, remoteExecutionContext?: unknown): void
  /** The trace and execution identity (trace, parent, run, turn, attempt) of the next turn. */
  setNextTurnTelemetry?(options: SendOptions | undefined): void
  /** Per-turn volatile dynamic context (dynamicSystemPrompt / dynamicTurnContext) without cache busting. */
  setNextTurnDynamicContext?(options: SendOptions | undefined): void
  setNextTurnVerificationBudget?(stamp: SendOptions["verificationBudget"]): void
  setNextTurnSemanticInterceptors?(
    stamp: SendOptions["semanticInterceptors"],
    approvalTtlMs?: number
  ): void
  closeInput?(): void
  drainPending?(reason: string): void
  restoreConversation?(messages: unknown): unknown
  scheduleSteerInputClose?(): void
  resolveCallReserve?(message: unknown): unknown
  requestCompact?(focus?: unknown): unknown
  requestCompactFrom?(turnId: string, focus?: string): Promise<void>
  pendingApprovals?: Map<
    string,
    {
      resolve(value: unknown): void
      input?: unknown
      suggestions?: unknown
      suppressAlwaysAllowRule?: unknown
      requiresExplicitConsent?: boolean
    }
  >
  pendingPluginToolCalls?: Map<string, { resolve(value: unknown): void }>
  pendingPluginHookCalls?: Map<string, { resolve(value: unknown): void }>
  pendingToolResultReviews?: Map<string, { resolve(value: unknown): void }>
  pendingProtocolExecs?: Map<
    string,
    { push(value: unknown): void; finish(value: unknown): void; fail(value: unknown): void }
  >
}
