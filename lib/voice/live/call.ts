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
import type { LiveVoicePhase, LiveVoiceTurn } from "./reducer"
import type { RealtimeToolRecord } from "./tool-runtime"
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

/** What was said and done, as the controller holds it. Each send replaces the last. */
export interface LiveVoiceCallTranscript {
  turns: LiveVoiceTurn[]
  tools: RealtimeToolRecord[]
}

export type LiveVoiceCallReport =
  | { kind: "phase"; phase: LiveVoicePhase }
  | { kind: "usage"; operationKey: string; usage: RealtimeUsage | { seconds?: number } }
  | { kind: "event"; name: string; attributes: Record<string, string | number | boolean> }

/** What the main window tells the calling window. */
export type LiveVoiceCallUpdate =
  /** The person is being asked about this tool call: hold the audio. */
  | { kind: "prompt"; toolCallId: string }
  /** The call must end; nothing more is saved. */
  | { kind: "ended"; code: LiveVoiceCallFailure }
