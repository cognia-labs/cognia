"use client"

/**
 * What each conversation override actually allows, for a list that reports it.
 *
 * A row's `allowComputerUse` and `requireHitlForWrites` are what the
 * conversation asked for; a turn also answers to the bot's capability ceiling,
 * the character that runs it and the bot's own write-confirmation default.
 * The Connections → Conversations list used to show the raw switches, so a
 * conversation whose bot ceiling (or character) kept Computer Use off still
 * read as "on". This hook resolves each row through the same resolvers the
 * turn uses (`resolveImEffectiveConfig` for the answering target and
 * character, `resolveComputerUseStanding`, `resolveRequireHitlForWrites`).
 */

import type { Character } from "@cognia/agent-config-types"
import { useLiveQuery } from "dexie-react-hooks"

import { resolveImEffectiveConfig } from "@/lib/connectors/effective-config"
import {
  resolveComputerUseStanding,
  type ComputerUseStanding,
} from "@/lib/connectors/permission-resolve"
import { listCharactersByIds } from "@/lib/db/characters"
import type { AdapterInstanceRow, ConversationOverrideRow } from "@/lib/db/connector-types"
import { getDb } from "@/lib/db/schema"
import { resolveRequireHitlForWrites } from "@/lib/skills/built-in/channel-ceiling"
import { parseConversationKey } from "@cognia/plugin-contract/types/connectors/event"

export interface ConversationStanding {
  computerUse: ComputerUseStanding
  /** Whether write skills wait for a person's confirmation here. */
  requireHitlForWrites: boolean
  /** The bot this conversation belongs to no longer exists. */
  adapterMissing: boolean
  /**
   * True when the bot defines enabled dispatch rules that can reroute a turn to
   * a different character, team or workflow per message (B07).
   */
  hasDynamicRoutingRules: boolean
}

function adapterIdOf(conversationKey: string): string | undefined {
  try {
    return parseConversationKey(conversationKey).adapterId
  } catch {
    return undefined
  }
}

/**
 * One row's standing, from the rows a turn would read. A conversation whose
 * bot is gone can run nothing, so it reports no Computer Use and the secure
 * write default.
 */
export function conversationStanding(input: {
  override: ConversationOverrideRow
  adapter: AdapterInstanceRow | undefined
  characters: ReadonlyMap<string, Pick<Character, "enableComputerUse">>
}): ConversationStanding {
  const { override, adapter } = input
  if (!adapter) {
    const requested = override.allowComputerUse === true
    return {
      computerUse: {
        requested,
        effective: false,
        limitedBy: requested ? ["adapter"] : [],
        managedByTarget: false,
      },
      requireHitlForWrites: resolveRequireHitlForWrites(undefined, override),
      adapterMissing: true,
      hasDynamicRoutingRules: false,
    }
  }
  const config = resolveImEffectiveConfig({
    adapter,
    override,
    rule: null,
    system: { mode: adapter.defaultMode ?? "auto", characterId: adapter.defaultCharacterId },
  })
  const characterId = config.character.effective
  return {
    computerUse: resolveComputerUseStanding({
      adapter,
      override,
      target: config.target.effective.kind,
      character: characterId ? input.characters.get(characterId) : undefined,
    }),
    requireHitlForWrites: resolveRequireHitlForWrites(adapter, override),
    adapterMissing: false,
    hasDynamicRoutingRules: Boolean(
      adapter.dispatchRules?.some(
        (rule) =>
          rule.enabled !== false &&
          Boolean(
            rule.action?.characterId?.trim() ||
            rule.action?.teamId?.trim() ||
            rule.action?.workflowId?.trim()
          )
      )
    ),
  }
}

/**
 * Standing per override id; `undefined` while the bots and characters load.
 * Re-resolves when the rows, a bot or a character change.
 */
export function useConversationStandings(
  overrides: readonly ConversationOverrideRow[] | undefined
): ReadonlyMap<string, ConversationStanding> | undefined {
  return useLiveQuery<ReadonlyMap<string, ConversationStanding> | undefined>(async () => {
    if (typeof window === "undefined" || !overrides) return undefined
    const adapterIds = [
      ...new Set(overrides.map((row) => adapterIdOf(row.conversationKey)).filter(Boolean)),
    ] as string[]
    const adapterRows = adapterIds.length ? await getDb().adapterInstances.bulkGet(adapterIds) : []
    const adapters = new Map<string, AdapterInstanceRow>()
    adapterRows.forEach((row) => {
      if (row) adapters.set(row.id, row)
    })
    // The character a turn runs is whatever routing resolves (an override, an
    // assignment, the bot's default), so ask the resolver rather than guess.
    const characterIds = new Set<string>()
    for (const row of overrides) {
      const adapter = adapters.get(adapterIdOf(row.conversationKey) ?? "")
      if (!adapter) continue
      const id = resolveImEffectiveConfig({
        adapter,
        override: row,
        rule: null,
        system: { mode: adapter.defaultMode ?? "auto", characterId: adapter.defaultCharacterId },
      }).character.effective
      if (id) characterIds.add(id)
    }
    const characters = new Map<string, Pick<Character, "enableComputerUse">>()
    for (const character of await listCharactersByIds([...characterIds])) {
      characters.set(character.id, character)
    }
    const standings = new Map<string, ConversationStanding>()
    for (const override of overrides) {
      standings.set(
        override.id,
        conversationStanding({
          override,
          adapter: adapters.get(adapterIdOf(override.conversationKey) ?? ""),
          characters,
        })
      )
    }
    return standings
  }, [overrides])
}
