"use client"

/**
 * A thread's own engine mode (ADR-0268 §2), in the composer's More menu.
 *
 * `useThreadEngineMode` decides whether the thread runs an official engine
 * (Claude Code on the Agent SDK rail, or a local Codex app-server
 * configuration) and in which mode: the thread's pick, else that engine's
 * default (Claude Code's runtime preferences, the Codex configuration's
 * options). It answers `null` on any other lane, so the toolbar offers no row
 * there. A pick is written to the thread's row and reaches the paired Host
 * with the engine.
 */

import { loggers } from "@cognia/logging"
import type { ChatSession } from "@cognia/agent-config-types"
import { resolveEngineMode, type EngineMode } from "@cognia/agent-contracts/engine-mode"

import { EngineModeSelect } from "@/components/agent/mode/engine-mode-select"
import { chooseSessionEngineMode } from "@/lib/agent/session-runtime-choice"
import type { AgentRuntimeRef } from "@/lib/ai/agent/runtime-catalog/types"
import { isCodexAppServerProtocol } from "@/lib/ai/agent/external/protocol-options"
import { useExternalAgentStore } from "@/stores/agent/external-agent-store"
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
  if (!session) return null
  // The resolver runs a Claude Code mode only on a person's own thread
  // (`claudeCodeEngineMode`): other session kinds keep Cognia's prompt.
  const claudeCode =
    ref.kind === "builtin" &&
    ref.engine === "claude-agent-sdk" &&
    (session.kind ?? "direct") === "direct"
  const codex = ref.kind === "external" && isCodexAppServerProtocol(agent?.protocol)
  if (!claudeCode && !codex) return null
  return resolveEngineMode(
    session.engineMode,
    claudeCode ? claudeCodeDefault : agent?.codexOptions?.engineMode
  )
}

export function ThreadEngineModeControl({
  sessionId,
  mode,
  disabled,
  triggerClassName,
}: {
  sessionId: string
  mode: EngineMode
  disabled?: boolean
  triggerClassName?: string
}) {
  return (
    <EngineModeSelect
      value={mode}
      disabled={disabled}
      triggerClassName={triggerClassName}
      onValueChange={(next) => {
        void chooseSessionEngineMode(sessionId, next).catch((error: unknown) => {
          loggers.chat.error("engine mode pick failed", error, { sessionId })
        })
      }}
    />
  )
}
