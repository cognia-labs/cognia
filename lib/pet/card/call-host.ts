// A voice call held in the pet card, on the main window's side (ADR-0273 §11).
// The speech module's call host does the work (`lib/voice/live/call-host.ts`);
// it is loaded with the first call, because it brings the live voice and tool
// runtimes with it, and this file keeps the order of what arrives meanwhile.

import type {
  LiveVoiceCallHandOver,
  LiveVoiceCallHandOverDecision,
  LiveVoiceCallPlan,
  LiveVoiceCallReport,
  LiveVoiceCallSession,
  LiveVoiceCallSessionRequest,
  LiveVoiceCallToolRequest,
  LiveVoiceCallToolResult,
  LiveVoiceCallTranscript,
} from "@/lib/voice/live/call"
import type { LiveVoiceCallHost, LiveVoiceCallHostDeps } from "@/lib/voice/live/call-host"

export interface PetCardCalls {
  prepare(
    callId: string,
    conversation: { sessionId: string; persona?: string }
  ): Promise<LiveVoiceCallPlan>
  openSession(callId: string, request: LiveVoiceCallSessionRequest): Promise<LiveVoiceCallSession>
  decideTool(callId: string, request: LiveVoiceCallToolRequest): Promise<{ approved: boolean }>
  runTool(callId: string, toolCallId: string): Promise<LiveVoiceCallToolResult>
  cancelTool(callId: string, toolCallId: string): Promise<void>
  decideHandOver(
    callId: string,
    request: LiveVoiceCallHandOver
  ): Promise<LiveVoiceCallHandOverDecision>
  save(callId: string, transcript: LiveVoiceCallTranscript): Promise<void>
  report(callId: string, report: LiveVoiceCallReport): Promise<void>
  end(callId: string, transcript: LiveVoiceCallTranscript): Promise<void>
  drop(): void
}

export function createPetCardCalls(
  deps: LiveVoiceCallHostDeps,
  /** `createLiveVoiceCallHost`, loaded when the first call is made. */
  load: (deps: LiveVoiceCallHostDeps) => Promise<LiveVoiceCallHost>
): PetCardCalls {
  let host: Promise<LiveVoiceCallHost> | null = null
  const ready = () => {
    const loading = (host ??= load(deps))
    // A load that failed is tried again by the next call.
    loading.catch(() => {
      if (host === loading) host = null
    })
    return loading
  }
  return {
    prepare: async (callId, conversation) => (await ready()).prepare(callId, conversation),
    openSession: async (callId, request) => (await ready()).openSession(callId, request),
    decideTool: async (callId, request) => (await ready()).decideTool(callId, request),
    runTool: async (callId, toolCallId) => (await ready()).runTool(callId, toolCallId),
    cancelTool: async (callId, toolCallId) => (await ready()).cancelTool(callId, toolCallId),
    decideHandOver: async (callId, request) => (await ready()).decideHandOver(callId, request),
    save: async (callId, transcript) => (await ready()).save(callId, transcript),
    report: async (callId, report) => (await ready()).report(callId, report),
    end: async (callId, transcript) => (await ready()).end(callId, transcript),
    drop() {
      void host?.then(
        (live) => live.drop(),
        () => {}
      )
    },
  }
}
