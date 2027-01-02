/**
 * A live voice call held in another window than its conversation (ADR-0273
 * §11). The window with the microphone runs the controller, the socket and the
 * audio (`./call-client`). The main window has the speech settings, the
 * provider keys, the plugin tools and the account database, so it prepares the
 * session, decides and runs tool calls, and saves the turns (`./call-host`).
 *
 * This file is what they say to each other. Plain data only: it crosses by
 * structured clone.
 */

import type {
  Experimental_RealtimeModelV4SessionConfig as RealtimeSessionConfig,
  Experimental_RealtimeModelV4ToolDefinition as RealtimeToolDefinition,
  Experimental_RealtimeModelV4Usage as RealtimeUsage,
} from "@ai-sdk/provider"

import type { LiveVoiceCallFailure } from "@/lib/runtime/live-voice-call"

import type { LiveVoiceContextLimits } from "./context"
import type { AnnouncementOutcome, HeardUtterance } from "./controller"
import type { HandOverDecision, HandOverRequest } from "./hand-over"
import type { LiveVoicePhase, LiveVoiceTurn } from "./reducer"
import type { RealtimeToolExecutionResult, RealtimeToolRecord } from "./tool-runtime"
import type { LiveVoiceInterruptionMode, LiveVoiceTurnMode } from "./turn-control"
import type {
  LiveVoiceCapabilities,
  LiveVoiceProviderId,
  LiveVoiceRegion,
  PreparedRealtimeSession,
} from "./types"

/** One deployment the call may be made to, best first in the plan. */
export interface LiveVoiceCallCandidate {
  deploymentId: string
  provider: LiveVoiceProviderId
  modelOrResource: string
  region: LiveVoiceRegion
  capabilities: LiveVoiceCapabilities
  turnMode: LiveVoiceTurnMode
  tools: RealtimeToolDefinition[]
}

/** What the call goes without, for the person to know. */
export interface LiveVoiceCallMissing {
  history: boolean
  tools: boolean
  droppedTools: number
  contextTruncated: boolean
}

export interface LiveVoiceCallPlan {
  candidates: LiveVoiceCallCandidate[]
  /** The conversation so far, screened. */
  contextTranscript?: string
  contextLimits: LiveVoiceContextLimits
  connectTimeoutMs: number
  microphoneId?: string
  interruptionMode: LiveVoiceInterruptionMode
  missing: LiveVoiceCallMissing
}

export interface LiveVoiceCallSessionRequest {
  deploymentId: string
  /** The controller is restoring a call that was already connected. */
  reconnect: boolean
  resumptionHandle?: string
}

export interface LiveVoiceCallSession {
  session: PreparedRealtimeSession
  sessionConfig: RealtimeSessionConfig
}

export interface LiveVoiceCallToolRequest {
  toolCallId: string
  toolName: string
  args: Record<string, unknown>
}

export type LiveVoiceCallToolResult = RealtimeToolExecutionResult

/** What the voice model handed over without saying what, for the main window to find out. */
export type LiveVoiceCallHandOver = HandOverRequest
export type LiveVoiceCallHandOverDecision = HandOverDecision

/** What was said and done, as the controller holds it. Each send replaces the last. */
export interface LiveVoiceCallTranscript {
  turns: LiveVoiceTurn[]
  tools: RealtimeToolRecord[]
}

export type LiveVoiceCallReport =
  | { kind: "phase"; phase: LiveVoicePhase }
  | { kind: "usage"; operationKey: string; usage: RealtimeUsage | { seconds?: number } }
  | { kind: "event"; name: string; attributes: Record<string, string | number | boolean> }
  /** The person said something. */
  | { kind: "heard"; utterance: HeardUtterance }
  /** How a line the main window wanted said has ended. */
  | { kind: "said"; line: number; outcome: AnnouncementOutcome }
  /** The person pressed stop. The voice has already ended. */
  | { kind: "stop" }

/** What the desk of the main window has the voice do (`./call-desk`). */
export type LiveVoiceCallOrder =
  /** Say this when nobody speaks. `line` names it in the report of how it ended. */
  | { kind: "say"; line: number; id: string; text: string }
  | { kind: "withdraw"; id: string }
  | { kind: "skip-reply" }
  | { kind: "silence" }

/** The tasks of the call, as far as one line tells them. */
export interface LiveVoiceCallTaskCount {
  total: number
  /** How many of them wait for a permission. */
  asking: number
}

/** What the main window tells the calling window. */
export type LiveVoiceCallUpdate =
  | LiveVoiceCallOrder
  | { kind: "tasks"; tasks: LiveVoiceCallTaskCount }
  /** Desktop tasks are possible, and this is the window they work in. */
  | { kind: "desktop"; window: string | null }
  /** The person is being asked about this tool call: hold the audio. */
  | { kind: "prompt"; toolCallId: string }
  /** The call must end; nothing more is saved. */
  | { kind: "ended"; code: LiveVoiceCallFailure }
