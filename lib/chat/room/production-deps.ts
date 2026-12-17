/**
 * The real `RoomRunnerDeps`: the same lib modules `use-team-chat.ts` always
 * imported, gathered behind one factory so the desktop renderer, the
 * headless Node backend and the `room_send` RPC arm construct one runner the same
 * way. Nothing here is React or store bound, which is the whole point.
 *
 * Tests that mock a module by specifier (`jest.mock("@/lib/ai/agent/execution/sidecar-client")`)
 * keep working through this file, because it imports the same specifiers.
 */

import {
  approveTool,
  closeSession,
  interruptSession,
  sendPrompt,
} from "@/lib/ai/agent/execution/sidecar-client"
import { resolveSendOptions } from "@/lib/claude/build-options"
import {
  preparePersonalHistory,
  preparePersonalDerivedHistory,
} from "@/lib/execution/personal-visibility"
import { runTurnMemory } from "@/lib/memory/run-turn-memory"
import { tryBuildMemoryDeps } from "@/lib/memory/runtime/build-deps"
import { loadPort } from "@/lib/modules/ports"
import { buildUtilityLlmClient } from "@/lib/ai/generation/utility-client"
import { runTitleTask } from "@/lib/ai/generation/run-title-task"
import { listMessages, persistMessages } from "@/lib/db/messages"
import { getSession, touchSession, updateSession } from "@/lib/db/sessions"
import { listCharactersByIds } from "@/lib/db/characters"
import { recordResultUsage } from "@/lib/db/session-usage"
import { bumpUnread } from "@/lib/db/session-state"
import { getTeam } from "@/lib/db/teams"
import { getExecutionBroker } from "@/lib/execution/broker"
import { runWithExecutionLease } from "@/lib/execution/admit"
import { slotKeyForTurn } from "@/lib/execution/slot-key"
import { resolveEffectiveCwdForSession } from "@/lib/chat/session-effective-cwd"
import { acquireChatLease, releaseChatLease } from "@/lib/execution/chat-lease"
import { recordChatToolApprovalDecision } from "@/lib/policy/action-review/chat-tool-channel"
import { pendingRecoveryPhase } from "@/lib/usage/compaction-metrics"
import type { RoomRunnerDeps } from "./runner-deps"
import {
  startToolExecutionRun,
  finishToolExecutionRun,
  LOCAL_PERSON_RUN,
  resolveExecutingRun,
} from "@/lib/execution/acting-authority"

export interface ProductionRoomDepsOptions {
  /** Debounce for the streaming Dexie write. Defaults to 250ms, 0 under test. */
  persistDelayMs?: number
}

export function createProductionRoomDeps(opts: ProductionRoomDepsOptions = {}): RoomRunnerDeps {
  return {
    ipc: {
      sendPrompt: (sessionId, prompt, options) => sendPrompt(sessionId, prompt, options),
      interruptSession: (sessionId) => interruptSession(sessionId),
      closeSession: (sessionId) => closeSession(sessionId),
      approveTool: (...args) => approveTool(...(args as Parameters<typeof approveTool>)),
    },
    // A member's outbound call is planned in its team session's origin; the
    // person watching the room answers what the plan leaves to them.
    outbound: {
      plan: async (request, approve) => {
        const { planOutboundAsk } = await import("@/lib/policy/action-review/plan-tool-call")
        const run = await resolveExecutingRun(request.sessionId)
        return planOutboundAsk(
          request,
          { unattended: false, executionRunId: run?.id ?? "" },
          approve
        )
      },
    },
    db: {
      getSession,
      updateSession,
      touchSession,
      getTeam,
      listCharactersByIds,
      listMessages,
      persistMessages,
      bumpUnread,
      recordResultUsage: async (input) => {
        await recordResultUsage(input as never)
      },
    },
    execution: {
      // Privacy provenance never establishes run ancestry. Members remain roots.
      startMemberRun: async (sessionId, { automated }) => {
        return (
          await startToolExecutionRun(sessionId, {
            ...(automated
              ? { automation: "service" as const }
              : { localAuthorization: LOCAL_PERSON_RUN }),
          })
        ).id
      },
      finishMemberRun: finishToolExecutionRun,
      isAtCapacity: (kind, sessionId) => getExecutionBroker().isAtCapacity(kind, sessionId),
      runWithExecutionLease: (request, run) => runWithExecutionLease(request as never, run),
      releaseChatLease,
      acquireChatLease: (input) => acquireChatLease(input as never),
      slotKeyForTurn: (input) => slotKeyForTurn(input as never),
      resolveEffectiveCwdForSession: (session) => resolveEffectiveCwdForSession(session),
    },
    ai: {
      preparePersonalHistory,
      preparePersonalDerivedHistory,
      resolveSendOptions,
      // The shared retrieval adapters, through the port the retrieval module provides.
      tryBuildRetrievalVectorDeps: async () => (await loadPort("retrieval-runtime"))?.vectorDeps(),
      tryBuildMemoryDeps: (config, twin) => tryBuildMemoryDeps(config as never, twin),
      generateSafeEmbedding: async (text, options) => {
        const retrieval = await loadPort("retrieval-runtime")
        if (!retrieval) throw new Error("retrieval runtime unavailable")
        return retrieval.embedQuery(text, options)
      },
      runTurnMemory: (sessionId, input) => runTurnMemory(sessionId, input as never),
      buildUtilityLlmClient: (args) => buildUtilityLlmClient(args as never),
      runTitleTask: (args) => runTitleTask(args as never),
      resolveProviderAttemptOptions: async (providerId, settings, modelId, previousOptions) => {
        const { resolveProviderAttemptOptions, applyProviderAttemptLimits } =
          await import("@/lib/ai/providers/provider-attempt-options")
        const attempt = await resolveProviderAttemptOptions(
          providerId,
          settings,
          undefined,
          false,
          modelId
        )
        return {
          ...attempt,
          ...applyProviderAttemptLimits(
            {
              ...previousOptions,
              provider: providerId,
              model: modelId ?? attempt.defaultModel,
              modelParams: attempt.modelParams,
            },
            settings,
            previousOptions?.modelParams?.maxOutputTokens
          ),
        }
      },
      pendingRecoveryPhase: (messages) => pendingRecoveryPhase(messages as never),
      applySdkSubagentBridge: (event, teamSessionId) => {
        // Guarded and lazy, exactly as the hook loaded it: a bridge throw must
        // never break the room loop, and the module is renderer-heavy.
        void import("@/lib/chat/sdk-subagent-bridge")
          .then(({ applySdkSubagentBridge }) => applySdkSubagentBridge(event, teamSessionId))
          .catch((err) => console.warn("sdkSubagentBridge (room) failed", err))
      },
      recordChatToolApprovalDecision,
    },
    now: () => Date.now(),
    newTurnId: () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    persistDelayMs: opts.persistDelayMs ?? (process.env.NODE_ENV === "test" ? 0 : 250),
  }
}
