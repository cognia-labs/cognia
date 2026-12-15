"use client"

import { loggers } from "@cognia/logging"
import type { ChatSession } from "@cognia/agent-config-types"
import {
  resolveEngineModeForLane,
  type EngineMode,
  type EngineModeLane,
} from "@cognia/agent-contracts/engine-mode"
import { useModeFeedback } from "@/hooks/chat/use-mode-feedback"
import { useHostStateActionOffered } from "@/hooks/data/use-host-state-action-offered"
import { useRuntimeSnapshot } from "@/hooks/use-runtime-snapshot"
import { isSupportAgentId } from "@/lib/support-agent/context"
import { aiSdkMinimalAvailableIn } from "@/lib/sync/host-state-offered-actions"

import { EngineModeSelect } from "@/components/agent/mode/engine-mode-select"
import { chooseSessionEngineMode } from "@/lib/agent/session-runtime-choice"
import type { AgentRuntimeRef } from "@/lib/ai/agent/runtime-catalog/types"
import { isCodexAppServerProtocol } from "@/lib/ai/agent/external/protocol-options"
import { useExternalAgentStore } from "@/stores/agent/external-agent-store"
import { useAiSdkPreferences } from "@/stores/settings/engine-preferences"
import { useSettingsStore } from "@/stores/settings"

/** The mode `session` runs its engine in on lane `ref`, or `null` when it runs none. */
export function useThreadEngineMode(
  session: ChatSession | null | undefined,
  ref: AgentRuntimeRef
): EngineMode | null {
  const agent = useExternalAgentStore((state) =>
    ref.kind === "external" ? state.agents[ref.agentId] : undefined
  )
  const claudeCodeDefault = useSettingsStore(
    (state) => state.settings?.claudeCodeRuntime?.engineMode
  )
  const sdk = useAiSdkPreferences()
  const snapshot = useRuntimeSnapshot()
  if (!session) return null
  if (ref.kind === "builtin" && ref.engine === "ai-sdk") {
    if ((session.kind ?? "direct") !== "direct" || isSupportAgentId(session.characterId))
      return null
    return sdk?.minimalDisabled || !aiSdkMinimalAvailableIn(snapshot)
      ? "enhanced"
      : resolveEngineModeForLane("ai-sdk", session.engineMode, sdk?.engineMode)
  }
  // The resolver runs a Claude Code mode only on a person's own thread
  // (`claudeCodeEngineMode`): other session kinds keep Cognia's prompt.
  const claudeCode =
    ref.kind === "builtin" &&
    ref.engine === "claude-agent-sdk" &&
    (session.kind ?? "direct") === "direct"
  const codex = ref.kind === "external" && isCodexAppServerProtocol(agent?.protocol)
  if (!claudeCode && !codex) return null
  return resolveEngineModeForLane(
    claudeCode ? "claude-agent-sdk" : "codex-app-server",
    session.engineMode,
    claudeCode ? claudeCodeDefault : agent?.codexOptions?.engineMode
  )
}

export function ThreadEngineModeControl({
  lane = "claude-agent-sdk",
  sessionId,
  mode,
  disabled,
  triggerClassName,
}: {
  lane?: EngineModeLane
  sessionId: string
  mode: EngineMode
  disabled?: boolean
  triggerClassName?: string
}) {
  const { reportSync, saveFailed } = useModeFeedback()
  const snapshot = useRuntimeSnapshot()
  const offered = useHostStateActionOffered("session.runtime")
  const blocked = useAiSdkPreferences()?.minimalDisabled
  const minimalUnavailable = !aiSdkMinimalAvailableIn(snapshot)
    ? "requiresHost"
    : blocked
      ? "disabled"
      : undefined
  return (
    <EngineModeSelect
      lane={lane}
      minimalUnavailable={minimalUnavailable}
      value={mode}
      disabled={disabled || !offered}
      triggerClassName={triggerClassName}
      onValueChange={(next) => {
        void chooseSessionEngineMode(sessionId, next)
          .then(reportSync)
          .catch((error: unknown) => {
            saveFailed()
            loggers.chat.error("engine mode pick failed", error, { sessionId })
          })
      }}
    />
  )
}
