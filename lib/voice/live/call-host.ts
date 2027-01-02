/**
 * The main window's half of a call held in another window (`./call`). One call
 * runs at a time, and it claims this window's live voice focus so read-aloud
 * and dictation keep quiet for it.
 *
 * Tool calls are decided here, by the same policy and the same approval cards
 * a call from the composer uses, and a tool only runs when this side approved
 * exactly that call: the other window never sends arguments to execute.
 */

import { agentTaskBoardHref } from "@/lib/agents/routes"
import { desktopWindowLabel, type DesktopWindow } from "@/lib/automation/desktop-window"
import { acquireLiveVoiceFocus, isLiveVoiceFocusActive } from "@/lib/runtime/audio-focus"
import { LiveVoiceCallError } from "@/lib/runtime/live-voice-call"
import { ensureSpeechProviderKeys, speechProviderKeys } from "@/lib/speech/provider-keys"
import { getLiveVoiceTurnControlPrefs, speechSettingsView } from "@/lib/speech/settings"
import { TELEMETRY_EVENT_CATALOG, type TelemetryEventName } from "@/lib/telemetry/events/catalog"
import { trackEvent } from "@/lib/telemetry/events/track-event"
import { ttsOrchestrator } from "@/lib/tts/tts-orchestrator"
import { DEFAULT_LIVE_VOICE_SETTINGS, type AppSettings } from "@cognia/agent-config-types"
import type { UIMessage } from "ai"

import { hasLiveVoiceCredential } from "./availability"
import {
  cancelRealtimeToolApproval,
  realtimeToolWillPrompt,
  requestRealtimeToolApproval,
} from "./approval"
import type {
  LiveVoiceCallHandOver,
  LiveVoiceCallHandOverDecision,
  LiveVoiceCallOrder,
  LiveVoiceCallPlan,
  LiveVoiceCallReport,
  LiveVoiceCallSession,
  LiveVoiceCallSessionRequest,
  LiveVoiceCallToolRequest,
  LiveVoiceCallTranscript,
  LiveVoiceCallUpdate,
} from "./call"
import { openCallDesk, type CallDesk, type CallVoice } from "./call-desk"
import type { AnnouncementOutcome } from "./controller"
import { desktopTasksPossible, useDesktopChoice } from "./desktop-choice"
import { createLiveVoiceTurnPersister, type LiveVoiceTurnPersister } from "./persist-turns"
import { classifyLiveVoiceError, screenLiveVoiceText, type LiveVoicePhase } from "./reducer"
import { buildLiveVoiceRuntimeBindings, type LiveVoiceRuntimeBindings } from "./runtime-bindings"
import {
  explainLiveVoiceUnavailability,
  resolveLiveVoiceSession,
  selectLiveVoiceCandidates,
  type LiveVoiceCandidate,
} from "./session"
import { tasksOfCall, type NumberedTask } from "./tasks"
import type { RealtimeToolExecutionResult } from "./tool-runtime"
import { resolveEffectiveTurnMode, type LiveVoiceTurnMode } from "./turn-control"
import { usesCallTools } from "./types"
import { recordLiveVoiceUsageLedger } from "./usage"

export interface LiveVoiceCallHostDeps {
  emit(callId: string, update: LiveVoiceCallUpdate): void
  /** The call's phase, or null when no call runs. */
  onPhase(phase: LiveVoicePhase | null): void
  /** The conversation's own permission mode, when it has one. */
  permissionMode(sessionId: string): AppSettings["permissionMode"] | null | undefined
  /** Turns were written: show them where the conversation is open. */
  onSaved(sessionId: string, messages: readonly UIMessage[]): void
  /**
   * The page of this window that shows the call's tasks: the one that asks for
   * something first. None without a task, and once the call is over.
   */
  onTaskPage(href: string | null): void
}

export interface LiveVoiceCallHost {
  /** Get a call ready. Rejects with {@link LiveVoiceCallError}. */
  prepare(
    callId: string,
    conversation: { sessionId: string; persona?: string }
  ): Promise<LiveVoiceCallPlan>
  openSession(callId: string, request: LiveVoiceCallSessionRequest): Promise<LiveVoiceCallSession>
  decideTool(callId: string, request: LiveVoiceCallToolRequest): Promise<{ approved: boolean }>
  /** Run a call this host approved, with the arguments it approved. */
  runTool(callId: string, toolCallId: string): Promise<RealtimeToolExecutionResult>
  cancelTool(callId: string, toolCallId: string): void
  /** Find out what the voice model handed over. It runs nothing. */
  decideHandOver(
    callId: string,
    request: LiveVoiceCallHandOver
  ): Promise<LiveVoiceCallHandOverDecision>
  save(callId: string, transcript: LiveVoiceCallTranscript): Promise<void>
  report(callId: string, report: LiveVoiceCallReport): void
  /** Hang up and save. Rejects when saving failed; calling again retries it. */
  end(callId: string, transcript: LiveVoiceCallTranscript): Promise<void>
  /** The calling window is gone, or its conversation is: end whatever runs. */
  drop(): void
}

interface Call {
  id: string
  sessionId: string
  instructions: string | undefined
  candidates: LiveVoiceCandidate[]
  bindings: LiveVoiceRuntimeBindings
  turnMode: LiveVoiceTurnMode
  persister: LiveVoiceTurnPersister | null
  provider: { provider: LiveVoiceCandidate["deployment"]["provider"]; model: string } | null
  toolCalls: Map<string, { abort: AbortController; approved: LiveVoiceCallToolRequest | null }>
  releaseFocus: () => void
  startedAt: number
  voice: RemoteVoice
  /** Works for the call's tasks once somebody can be talked to. */
  desk: CallDesk | null
  /** Stop telling the other window where desktop tasks work. */
  leaveDesktop: () => void
}

interface RemoteVoice extends CallVoice {
  /** The other window reports how a line ended. */
  said(line: number, outcome: AnnouncementOutcome): void
}

/** The voice of the other window, for the desk in this one. */
function remoteVoice(order: (order: LiveVoiceCallOrder) => void): RemoteVoice {
  const lines = new Map<number, (outcome: AnnouncementOutcome) => void>()
  let last = 0
  return {
    announce: (id, text) =>
      new Promise((settle) => {
        const line = ++last
        lines.set(line, settle)
        order({ kind: "say", line, id, text })
      }),
    withdrawAnnouncement: (id) => order({ kind: "withdraw", id }),
    skipReply: () => order({ kind: "skip-reply" }),
    silence: () => order({ kind: "silence" }),
    said(line, outcome) {
      lines.get(line)?.(outcome)
      lines.delete(line)
    },
  }
}

function taskPageOf(tasks: readonly NumberedTask[]): string | null {
  const [asking] = tasks.flatMap(({ approvals }) => approvals)
  if (asking) return `/agent-runs?run=${encodeURIComponent(asking.runId)}`
  const [only, more] = tasks
  return only ? agentTaskBoardHref(only.task.agentId, more ? undefined : only.task.id) : null
}

/** The persona, then the person's own live voice instructions, screened. */
function instructionsOf(persona: string | undefined, own: string | undefined): string | undefined {
  // A part the redaction gate refuses is left out: the call still works.
  const parts = [persona, own].flatMap((part) => {
    const screened = part?.trim() ? screenLiveVoiceText(part) : null
    return screened ? [screened] : []
  })
  return parts.length > 0 ? parts.join("\n\n") : undefined
}

/** A result that survives the trip back: tools may return anything. */
function plain(outcome: RealtimeToolExecutionResult): RealtimeToolExecutionResult {
  if (outcome.error !== undefined) return { error: String(outcome.error) }
  if (outcome.result === undefined) return {}
  const effect = outcome.effect ? { effect: outcome.effect } : {}
  try {
    return { result: JSON.parse(JSON.stringify(outcome.result) ?? "null") as unknown, ...effect }
  } catch {
    return { result: String(outcome.result), ...effect }
  }
}

function isVoiceEvent(name: string): name is TelemetryEventName {
  return name.startsWith("voice.") && Object.hasOwn(TELEMETRY_EVENT_CATALOG, name)
}

export function createLiveVoiceCallHost(deps: LiveVoiceCallHostDeps): LiveVoiceCallHost {
  let current: Call | null = null
  /** Bumped when a call begins or ends, so a slow preparation knows it is stale. */
  let generation = 0
  /** The call that ended last: what it cost may be told after that. */
  let ended: Pick<Call, "id" | "sessionId" | "provider"> | null = null
  /** Transcripts of ended calls that could not be saved yet. */
  const unsaved = new Map<string, LiveVoiceTurnPersister>()

  const callOf = (callId: string): Call => {
    if (current?.id !== callId) throw new LiveVoiceCallError("conversation-changed")
    return current
  }

  const cancelToolCall = (call: Call, toolCallId: string) => {
    call.toolCalls.get(toolCallId)?.abort.abort(new Error("live voice tool call was cancelled"))
    call.toolCalls.delete(toolCallId)
    cancelRealtimeToolApproval(call.sessionId, toolCallId)
  }

  const release = (call: Call) => {
    generation += 1
    if (current === call) current = null
    ended = { id: call.id, sessionId: call.sessionId, provider: call.provider }
    for (const toolCallId of [...call.toolCalls.keys()]) cancelToolCall(call, toolCallId)
    call.releaseFocus()
    call.leaveDesktop()
    call.desk?.close()
    deps.onTaskPage(null)
    deps.onPhase(null)
  }

  const openDesk = (call: Call) => {
    call.desk = openCallDesk({
      voice: call.voice,
      answerAt: "in the Cognia window, which the line about the tasks on the call card opens",
      onTasks: (all, atDesktop) => {
        const tasks = tasksOfCall(all, call.startedAt)
        const asking = tasks.filter(
          ({ task, approvals }) => approvals.length > 0 || atDesktop.has(task.id)
        ).length
        deps.onTaskPage(taskPageOf(tasks))
        deps.emit(call.id, { kind: "tasks", tasks: { total: tasks.length, asking } })
      },
    })
    call.desk.at(call.sessionId)
    void desktopTasksPossible().then((possible) => {
      if (!possible || current !== call) return
      const tell = ({ window }: { window: DesktopWindow | null }) =>
        deps.emit(call.id, { kind: "desktop", window: window && desktopWindowLabel(window) })
      tell(useDesktopChoice.getState())
      call.leaveDesktop = useDesktopChoice.subscribe((next, before) => {
        if (next.window !== before.window) tell(next)
      })
    })
  }

  const flush = async (
    callId: string,
    persister: LiveVoiceTurnPersister,
    transcript: LiveVoiceCallTranscript
  ) => {
    unsaved.set(callId, persister)
    try {
      await persister.flush(transcript.turns, transcript.tools)
    } catch (error) {
      // Its conversation or account is gone: there is nowhere left to save to.
      if (!persister.isInvalidated) throw error
    }
    unsaved.delete(callId)
    persister.dispose()
  }

  const drop = () => {
    generation += 1
    const call = current
    if (!call) return
    release(call)
    if (call.persister) {
      // What was said is with the persister already.
      void flush(call.id, call.persister, { turns: [], tools: [] }).catch((error) =>
        console.warn("a dropped live voice call could not be saved", error)
      )
    }
  }

  return {
    async prepare(callId, { sessionId, persona }) {
      drop()
      if (isLiveVoiceFocusActive()) throw new LiveVoiceCallError("busy")
      const mine = ++generation
      const releaseFocus = acquireLiveVoiceFocus(`live-voice-call:${callId}`)
      const stale = () => {
        if (mine !== generation) throw new LiveVoiceCallError("conversation-changed")
      }
      try {
        await ensureSpeechProviderKeys()
        stale()
        const settings = speechSettingsView.get()
        const live = settings?.liveVoice
        const credentials = { hasCredential: hasLiveVoiceCredential(speechProviderKeys()) }
        const candidates = selectLiveVoiceCandidates(live, credentials)
        if (candidates.length === 0) {
          throw new LiveVoiceCallError(explainLiveVoiceUnavailability(live, credentials))
        }
        ttsOrchestrator.stop()
        const limits = {
          turnLimit: live?.historyTurnLimit ?? DEFAULT_LIVE_VOICE_SETTINGS.historyTurnLimit,
          characterLimit:
            live?.historyCharacterLimit ?? DEFAULT_LIVE_VOICE_SETTINGS.historyCharacterLimit,
        }
        const permissionMode = deps.permissionMode(sessionId)
        const bindings = await buildLiveVoiceRuntimeBindings({
          sessionId,
          usesTools: candidates.some(({ capabilities }) => usesCallTools(capabilities)),
          policy: {
            toolRules: settings?.agentPermissions?.toolRules,
            alwaysAllowTools: settings?.alwaysAllowTools,
            ...(permissionMode ? { permissionMode } : {}),
          },
          ...(settings?.permissionMode ? { defaultPermissionMode: settings.permissionMode } : {}),
          limits,
          taskCall: {
            callId,
            chatId: () => sessionId,
            ensureChat: async () => sessionId,
          },
        })
        stale()
        const prefs = getLiveVoiceTurnControlPrefs(settings)
        current = {
          id: callId,
          sessionId,
          instructions: instructionsOf(persona, live?.instructions),
          candidates,
          bindings,
          turnMode: prefs.turnMode,
          persister: null,
          provider: null,
          toolCalls: new Map(),
          releaseFocus,
          startedAt: Date.now(),
          voice: remoteVoice((order) => deps.emit(callId, order)),
          desk: null,
          leaveDesktop: () => {},
        }
        deps.onPhase("connecting")
        return {
          candidates: candidates.map(({ deployment, capabilities, modelOrResource }) => ({
            deploymentId: deployment.id,
            provider: deployment.provider,
            modelOrResource,
            region: deployment.region,
            capabilities,
            turnMode: resolveEffectiveTurnMode(prefs.turnMode, capabilities),
            tools: usesCallTools(capabilities) ? (bindings.tools ?? []) : [],
          })),
          ...(bindings.contextTranscript ? { contextTranscript: bindings.contextTranscript } : {}),
          contextLimits: limits,
          connectTimeoutMs: live?.connectTimeoutMs ?? DEFAULT_LIVE_VOICE_SETTINGS.connectTimeoutMs,
          ...(settings?.selectedMicId ? { microphoneId: settings.selectedMicId } : {}),
          interruptionMode: prefs.interruptionMode,
          missing: {
            history: bindings.historyUnavailable,
            tools: bindings.toolsUnavailable,
            droppedTools: bindings.droppedTools.length,
            contextTruncated: bindings.contextTruncated === true,
          },
        }
      } catch (error) {
        releaseFocus()
        throw error
      }
    },

    async openSession(callId, { deploymentId, reconnect, resumptionHandle }) {
      const call = callOf(callId)
      const candidate = call.candidates.find((entry) => entry.deployment.id === deploymentId)
      const live = speechSettingsView.get()?.liveVoice
      if (!candidate || !live) throw new LiveVoiceCallError("none-eligible")
      let resolved
      try {
        resolved = await resolveLiveVoiceSession({
          // Exactly the deployment the call is trying: the calling window walks
          // the candidates, because only it sees a socket or microphone fail.
          settings: {
            ...live,
            fallbackEnabled: false,
            preferredDeploymentId: deploymentId,
            deployments: [candidate.deployment],
          },
          instructions: call.instructions,
          tools: usesCallTools(candidate.capabilities) ? call.bindings.tools : undefined,
          apiKeys: speechProviderKeys(),
          ...(resumptionHandle ? { resumptionHandle } : {}),
          turnMode: resolveEffectiveTurnMode(call.turnMode, candidate.capabilities),
          interruptionMode: getLiveVoiceTurnControlPrefs().interruptionMode,
        })
      } catch (error) {
        const { code } = classifyLiveVoiceError(
          error instanceof Error ? error : new Error(String(error)),
          { stage: "provider" }
        )
        throw new LiveVoiceCallError(code)
      }
      callOf(callId)
      const { session, sessionConfig } = resolved
      if (!reconnect) {
        // The one before never connected, so it holds nothing.
        call.persister?.dispose()
        call.provider = { provider: session.provider, model: session.modelOrResource }
        const persister = createLiveVoiceTurnPersister({
          sessionId: call.sessionId,
          callId,
          provenance: {
            provider: session.provider,
            modelOrResource: session.modelOrResource,
            region: session.region,
          },
          startedAt: Date.now(),
          inheritedPersonalMarks: call.bindings.inheritedPersonalMarks,
          onPersisted: (messages) => {
            if (messages.length > 0) deps.onSaved(call.sessionId, messages)
          },
          onInvalidated: () => {
            if (current !== call || call.persister !== persister) return
            release(call)
            deps.emit(callId, { kind: "ended", code: "conversation-changed" })
          },
        })
        call.persister = persister
      }
      return { session, sessionConfig }
    },

    async decideTool(callId, request) {
      const call = callOf(callId)
      const { toolCallId, toolName, args } = request
      const execution = call.bindings.toolExecution
      if (!execution?.allowedToolNames.has(toolName) || call.toolCalls.has(toolCallId)) {
        return { approved: false }
      }
      const entry = { abort: new AbortController(), approved: null as typeof request | null }
      call.toolCalls.set(toolCallId, entry)
      if (realtimeToolWillPrompt(call.sessionId, toolName, execution.policy, args)) {
        deps.emit(callId, { kind: "prompt", toolCallId })
      }
      const { approved } = await requestRealtimeToolApproval({
        sessionId: call.sessionId,
        callId: toolCallId,
        toolName,
        args,
        policy: execution.policy,
        signal: entry.abort.signal,
      })
      if (!approved || entry.abort.signal.aborted) {
        call.toolCalls.delete(toolCallId)
        return { approved: false }
      }
      entry.approved = request
      return { approved: true }
    },

    async runTool(callId, toolCallId) {
      const call = callOf(callId)
      const entry = call.toolCalls.get(toolCallId)
      const execution = call.bindings.toolExecution
      if (!entry?.approved || !execution) return { error: "tool call was not approved" }
      const { toolName, args } = entry.approved
      // One approval is one run.
      entry.approved = null
      try {
        return plain(
          await execution.execute({
            sessionId: call.sessionId,
            callId: toolCallId,
            name: toolName,
            args,
            signal: entry.abort.signal,
          })
        )
      } finally {
        call.toolCalls.delete(toolCallId)
      }
    },

    cancelTool(callId, toolCallId) {
      if (current?.id === callId) cancelToolCall(current, toolCallId)
    },

    async decideHandOver(callId, request) {
      const { bindings } = callOf(callId)
      if (!bindings.decideHandOver) return { calls: [] }
      return bindings.decideHandOver(request)
    },

    async save(callId, { turns, tools }) {
      await callOf(callId).persister?.append(turns, tools)
    },

    report(callId, report) {
      if (report.kind === "usage") {
        const billed = current?.id === callId ? current : ended
        if (billed?.id !== callId || !billed.provider) return
        void recordLiveVoiceUsageLedger({
          callId,
          operationKey: report.operationKey,
          sessionId: billed.sessionId,
          ...billed.provider,
          usage: report.usage,
        })
        return
      }
      const call = current
      if (call?.id !== callId) return
      switch (report.kind) {
        case "phase":
          // It listens from the moment it is connected.
          if (!call.desk && report.phase === "listening") openDesk(call)
          deps.onPhase(report.phase)
          return
        case "heard":
          call.desk?.heard(report.utterance)
          return
        case "said":
          call.voice.said(report.line, report.outcome)
          return
        case "stop":
          call.desk?.stop()
          return
        case "event":
          if (isVoiceEvent(report.name)) void trackEvent(report.name, report.attributes as never)
          return
      }
    },

    async end(callId, transcript) {
      const call = current
      if (call?.id === callId) {
        release(call)
        if (call.persister) await flush(callId, call.persister, transcript)
        return
      }
      const persister = unsaved.get(callId)
      if (persister) await flush(callId, persister, transcript)
    },

    drop,
  }
}
