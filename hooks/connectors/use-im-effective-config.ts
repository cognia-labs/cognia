"use client"

/**
 * Live IM effective-configuration lookup, running the SAME
 * `resolveImEffectiveConfig` the bus, `/status` and the override dialog run.
 *
 * The chip, the override dialog and the routing pipeline must never disagree
 * about what a conversation currently behaves like, so none of them may
 * re-derive it. This hook is the one adapter between the resolver (pure, takes
 * rows) and a React surface (needs the adapter row loaded from Dexie).
 *
 * ## Why the caller supplies the override row
 *
 * Liveness is the caller's choice, not this hook's. The conversation header
 * wants a live row so the chip updates the moment an SLA step or another shell
 * rewrites the mode. The override dialog deliberately holds the row it opened
 * with, so its form does not re-seed under the operator mid-edit. Reading the
 * row here would take that choice away from both.
 *
 * ## Why `rule: null`
 *
 * A dispatch rule matches the NEXT inbound message by its text, sender and
 * channel. A UI has no such event in hand, so there is no honest rule hit to
 * pass, and inventing one would report a route the bot may never take.
 * `renderStatus`'s closing line already says this out loud to end users.
 * Consequence worth knowing: for a conversation routed by a dispatch rule, the
 * chip shows the layer BELOW the rule, which is what "no message pending" means.
 *
 * ## The scope comes from the bound session
 *
 * A group's character team answers it directly, outranking a bound Squad or
 * workflow, while a one-to-one chat ignores it (ADR-0177). The scope
 * the bus reads off each event is what the override's session last stamped,
 * so the hook reads it there and the chip agrees with the next turn.
 */

import { useLiveQuery } from "dexie-react-hooks"

import { useModelSelectionSettings } from "@/hooks/ai/use-model-settings"
import { platformScopeOf } from "@/lib/chat/room/kind"
import { resolveImEffectiveConfig } from "@/lib/connectors/effective-config"
import { resolveBinding } from "@/lib/connectors/policy-resolve"
import type { ConversationOverrideRow } from "@/lib/db/connector-types"
import { getDb } from "@/lib/db/schema"

export type ImEffectiveConfig = ReturnType<typeof resolveImEffectiveConfig>

export interface UseImEffectiveConfigInput {
  /** Omit (or pass empty) before the conversation key has been parsed. */
  adapterId: string | null | undefined
  /**
   * The conversation's override row, or `null` when it has none. `undefined`
   * is treated as "none" rather than "still loading": the resolver answers
   * correctly from the adapter defaults either way, and blocking on it would
   * leave the chip blank on every conversation that never pinned anything.
   */
  override: ConversationOverrideRow | null | undefined
}

/**
 * Returns `undefined` while the adapter row has not loaded, and for an unknown
 * adapter id. A resolved config without its adapter would be a fabricated
 * answer, not a partial one.
 */
export function useImEffectiveConfig(
  input: UseImEffectiveConfigInput
): ImEffectiveConfig | undefined {
  const { adapterId, override } = input
  const autoIsOff = useModelSelectionSettings().autoRouting?.enabled !== true
  return useLiveQuery<ImEffectiveConfig | undefined>(async () => {
    if (typeof window === "undefined" || !adapterId) return undefined
    const db = getDb()
    const adapter = await db.adapterInstances.get(adapterId)
    if (!adapter) return undefined
    const characterId = override?.characterDisabled
      ? undefined
      : (override?.characterId ?? adapter.defaultCharacterId)
    const [session, character] = await Promise.all([
      override?.sessionId ? db.sessions.get(override.sessionId) : undefined,
      characterId ? db.characters.get(characterId) : undefined,
    ])
    const binding = resolveBinding({
      adapter,
      override: override ?? null,
      character: character ?? null,
    })
    const scope = session?.platformBinding ? platformScopeOf(session.platformBinding) : undefined
    return resolveImEffectiveConfig({
      adapter,
      override: override ?? null,
      rule: null,
      system: {
        mode: binding.mode,
        characterId: binding.characterId,
        modeSource: binding.modeSource,
      },
      session,
      autoIsOff,
      ...(scope ? { scope } : {}),
    })
    // `override` is depended on by identity: Dexie hands back a fresh object on
    // every write, so a re-resolve is exactly what a changed row should cause.
  }, [adapterId, override, autoIsOff])
}
