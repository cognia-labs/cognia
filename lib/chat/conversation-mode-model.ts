/**
 * The model a conversation's agent mode brings, for every surface that names the
 * model of its next turn: the composer, the conversation lists, `/cost` and
 * `/context`. The send path reads the same mode among more sources.
 */

import type { ModelSource } from "@/lib/ai/app-default-model"
import { sessionComposition } from "@/lib/agent/session-runtime-choice"
import { buildAgentModeSessionUpdate } from "@/lib/agent/mode-session-update"
import { resolveTurnAgentMode } from "@/lib/agent/composition/turn-agent-mode"
import { claudeCodeEngineMode } from "@/lib/claude/engine-mode-options"
import type { AgentRuntimeRef } from "@/lib/ai/agent/runtime-catalog/types"
import type { AppSettings, ChatSession } from "@cognia/agent-config-types"
import type { AgentCompositionSelectionV1 } from "@cognia/agent-config-types/agent-composition"

export function conversationModeModel(input: {
  session: Pick<Partial<ChatSession>, "kind" | "engineMode"> | null | undefined
  runtimeRef: AgentRuntimeRef | undefined
  composition: AgentCompositionSelectionV1
  settings: Pick<AppSettings, "claudeCodeRuntime"> | null | undefined
}): ModelSource | undefined {
  const { session, runtimeRef, composition, settings } = input
  // A Claude Code thread in an engine mode of its own runs no Cognia mode.
  const engineOwnsMode =
    runtimeRef?.kind === "builtin" &&
    claudeCodeEngineMode({
      runtime: runtimeRef.engine,
      session: { kind: session?.kind ?? "direct", engineMode: session?.engineMode },
      settings,
      otherSurface: false,
    }) !== undefined
  if (engineOwnsMode) return undefined
  const { mode } = resolveTurnAgentMode({ selection: composition, chat: true })
  if (!mode) return undefined
  const { model, provider } = buildAgentModeSessionUpdate(mode)
  return model ? { model, provider } : undefined
}

/**
 * `conversationModeModel` for a list of stored conversations. Each mode is looked
 * up once: a list has far more conversations than modes. Build a new reader when
 * the modes, the compositions or the settings change.
 */
export function createModeModelReader(settings: Pick<AppSettings, "claudeCodeRuntime"> | null) {
  const known = new Map<string, ModelSource | undefined>()
  return (
    session: Partial<ChatSession>,
    runtimeRef: AgentRuntimeRef | undefined
  ): ModelSource | undefined => {
    const composition = sessionComposition(
      session.id ? { id: session.id, composition: session.composition } : undefined
    )
    const engine = runtimeRef?.kind === "builtin" ? runtimeRef.engine : ""
    const key = [composition.presetId, engine, session.kind, session.engineMode].join("|")
    if (!known.has(key)) {
      known.set(key, conversationModeModel({ session, runtimeRef, composition, settings }))
    }
    return known.get(key)
  }
}
