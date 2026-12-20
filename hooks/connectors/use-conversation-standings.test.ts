/**
 * @jest-environment jsdom
 */

import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { renderHook, waitFor } from "@testing-library/react"

import { getDb } from "@/lib/db/schema"
import type { AdapterInstanceRow, ConversationOverrideRow } from "@/lib/db/connector-types"
import { defaultTriggerPolicyFor } from "@cognia/plugin-contract/types/connectors/policy"

import { conversationStanding, useConversationStandings } from "./use-conversation-standings"

function adapter(patch: Partial<AdapterInstanceRow> = {}): AdapterInstanceRow {
  return {
    id: "bot_1",
    type: "telegram",
    displayName: "Bot",
    enabled: true,
    transportMode: "longpoll",
    settings: {},
    credentialsRef: { keyringService: "cognia", accounts: [] },
    trigger: defaultTriggerPolicyFor("telegram"),
    defaultMode: "auto",
    mediaModelPolicy: "local_extract_only",
    createdAt: 0,
    updatedAt: 0,
    ...patch,
  }
}

function override(patch: Partial<ConversationOverrideRow> = {}): ConversationOverrideRow {
  return {
    id: "cov_1",
    conversationKey: "telegram:bot_1:chat_1",
    sessionId: "s1",
    createdAt: 0,
    updatedAt: 0,
    ...patch,
  } as ConversationOverrideRow
}

const characters = new Map([
  ["char_cu", { enableComputerUse: true }],
  ["char_plain", { enableComputerUse: false }],
])

describe("conversationStanding (B07)", () => {
  it("reports a request the bot's capability ceiling keeps off as limited, not on", () => {
    const standing = conversationStanding({
      override: override({ allowComputerUse: true, characterId: "char_cu" }),
      adapter: adapter({ hostCapabilityCeiling: ["ocr"] }),
      characters,
    })
    expect(standing.computerUse).toEqual({
      requested: true,
      effective: false,
      limitedBy: ["adapter"],
      managedByTarget: false,
    })
  })

  it("names the character when it is the layer that keeps Computer Use off", () => {
    const standing = conversationStanding({
      override: override({ allowComputerUse: true, characterId: "char_plain" }),
      adapter: adapter(),
      characters,
    })
    expect(standing.computerUse).toMatchObject({ effective: false, limitedBy: ["character"] })
  })

  it("is effective when every layer allows it", () => {
    const standing = conversationStanding({
      override: override({ allowComputerUse: true }),
      adapter: adapter({ defaultCharacterId: "char_cu" }),
      characters,
    })
    expect(standing.computerUse).toMatchObject({ effective: true, limitedBy: [] })
  })

  it("leaves Computer Use to a team that answers, past the character", () => {
    const standing = conversationStanding({
      override: override({ allowComputerUse: true, squadId: "team_1", characterId: "char_plain" }),
      adapter: adapter(),
      characters,
    })
    expect(standing.computerUse).toMatchObject({ effective: true, managedByTarget: true })
  })

  it("reads write confirmation through the bot's default", () => {
    expect(
      conversationStanding({
        override: override(),
        adapter: adapter({ requireHitlForWrites: false }),
        characters,
      }).requireHitlForWrites
    ).toBe(false)
    expect(
      conversationStanding({
        override: override({ requireHitlForWrites: true }),
        adapter: adapter({ requireHitlForWrites: false }),
        characters,
      }).requireHitlForWrites
    ).toBe(true)
  })

  it("reports nothing effective for a conversation whose bot is gone", () => {
    const standing = conversationStanding({
      override: override({ allowComputerUse: true }),
      adapter: undefined,
      characters,
    })
    expect(standing).toMatchObject({
      adapterMissing: true,
      computerUse: { requested: true, effective: false, limitedBy: ["adapter"] },
    })
  })
})

describe("useConversationStandings", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })
  beforeEach(restoreDb)

  it("resolves every row from the stored bot and character", async () => {
    await getDb().adapterInstances.put(adapter({ defaultCharacterId: "char_db" }))
    await getDb().characters.put({
      id: "char_db",
      name: "Operator",
      enableComputerUse: true,
      createdAt: 0,
      updatedAt: 0,
    } as never)
    const rows = [override({ allowComputerUse: true })]
    const { result } = renderHook(() => useConversationStandings(rows))
    await waitFor(() => expect(result.current).toBeDefined())
    expect(result.current?.get("cov_1")?.computerUse).toMatchObject({
      requested: true,
      effective: true,
    })
    expect(result.current?.get("cov_1")?.hasDynamicRoutingRules).toBe(false)
  })

  it("flags when an adapter defines enabled dispatch rules that can override target or character (B07)", () => {
    const withRule = conversationStanding({
      override: override({ allowComputerUse: true }),
      adapter: adapter({
        dispatchRules: [
          {
            id: "r1",
            enabled: true,
            match: {},
            action: { characterId: "char_other" },
          } as never,
        ],
      }),
      characters: new Map(),
    })
    expect(withRule.hasDynamicRoutingRules).toBe(true)

    const disabledRule = conversationStanding({
      override: override({ allowComputerUse: true }),
      adapter: adapter({
        dispatchRules: [
          {
            id: "r2",
            enabled: false,
            match: {},
            action: { characterId: "char_other" },
          } as never,
        ],
      }),
      characters: new Map(),
    })
    expect(disabledRule.hasDynamicRoutingRules).toBe(false)

    const whitespaceRule = conversationStanding({
      override: override({ allowComputerUse: true }),
      adapter: adapter({
        dispatchRules: [
          {
            id: "r3",
            enabled: true,
            match: {},
            action: { characterId: "   ", teamId: "" },
          } as never,
        ],
      }),
      characters: new Map(),
    })
    expect(whitespaceRule.hasDynamicRoutingRules).toBe(false)
  })
})
