import {
  EMPTY_NEW_CHAT_DRAFT,
  mergeNewChatDraft,
  newChatDraftLane,
  newChatDraftRowPatch,
  newChatDraftSeedOf,
  sameDraftValue,
} from "./new-chat-draft"

describe("mergeNewChatDraft", () => {
  it("adds picks and drops the ones given as undefined", () => {
    const draft = mergeNewChatDraft(EMPTY_NEW_CHAT_DRAFT, {
      model: "claude-opus-5-5",
      providerOverride: "anthropic",
      thinkingLevel: "high",
    })
    expect(draft).toEqual({
      model: "claude-opus-5-5",
      providerOverride: "anthropic",
      thinkingLevel: "high",
    })
    expect(mergeNewChatDraft(draft, { model: undefined, providerOverride: undefined })).toEqual({
      thinkingLevel: "high",
    })
  })

  it("returns the shared empty draft once nothing is left", () => {
    const draft = mergeNewChatDraft(EMPTY_NEW_CHAT_DRAFT, { thinkingLevel: "low" })
    expect(mergeNewChatDraft(draft, { thinkingLevel: undefined })).toBe(EMPTY_NEW_CHAT_DRAFT)
  })
})

describe("newChatDraftSeedOf", () => {
  it("copies the welcome's one-turn skills without borrowing a conversation's selection", () => {
    const chat = { activeSessionId: null, permissionMode: null, ephemeralSkillIds: ["verify"] }
    const draft = newChatDraftSeedOf({}, chat)
    chat.ephemeralSkillIds.push("later")
    expect(draft).toEqual({ ephemeralSkillIds: ["verify"] })
    expect(newChatDraftSeedOf({}, { ...chat, activeSessionId: "other" })).toEqual({})
    expect(newChatDraftRowPatch(draft, {})).toBeNull()
  })

  it("adds the welcome's permission while no session is active", () => {
    expect(
      newChatDraftSeedOf(
        { thinkingLevel: "high" },
        { activeSessionId: null, permissionMode: "plan" }
      )
    ).toEqual({ thinkingLevel: "high", permissionMode: "plan" })
  })

  it("leaves a focused session's permission out: it is that session's, not a draft", () => {
    expect(
      newChatDraftSeedOf(
        { thinkingLevel: "high" },
        { activeSessionId: "s1", permissionMode: "plan" }
      )
    ).toEqual({ thinkingLevel: "high" })
  })

  it("adds no permission when the welcome left it unset", () => {
    expect(newChatDraftSeedOf({}, { activeSessionId: null, permissionMode: null })).toEqual({})
  })
})

describe("newChatDraftRowPatch", () => {
  it("is null for an empty draft", () => {
    expect(newChatDraftRowPatch({}, {})).toBeNull()
  })

  it("writes a model with its provider, and Auto with none", () => {
    expect(
      newChatDraftRowPatch({ model: "claude-opus-5-5", providerOverride: "anthropic" }, {})
    ).toEqual({ model: "claude-opus-5-5", providerOverride: "anthropic" })
    expect(newChatDraftRowPatch({ model: "auto", providerOverride: "anthropic" }, {})).toEqual({
      model: "auto",
      providerOverride: undefined,
    })
  })

  it("writes both halves of the effort tier", () => {
    expect(newChatDraftRowPatch({ thinkingLevel: "high" }, {})).toEqual({
      effort: "high",
      thinkingLevel: "high",
    })
  })

  it("writes the welcome's permission", () => {
    expect(newChatDraftRowPatch({ permissionMode: "plan" }, {})).toEqual({ permissionMode: "plan" })
  })

  it("merges per-agent picks over the ones the new row inherited", () => {
    expect(
      newChatDraftRowPatch(
        { externalAgentModels: { codex: { kind: "native", modelId: "gpt-6" } } },
        {
          externalAgentModels: {
            codex: { kind: "native", modelId: "gpt-5" },
            pi: { kind: "native", modelId: "pi-1" },
          },
        }
      )
    ).toEqual({
      externalAgentModels: {
        codex: { kind: "native", modelId: "gpt-6" },
        pi: { kind: "native", modelId: "pi-1" },
      },
    })
  })

  it("leaves the lane, mode and character to the create seed", () => {
    expect(
      newChatDraftRowPatch(
        {
          runtimeRef: { kind: "builtin", engine: "ai-sdk" },
          composition: { presetId: "minimal" },
          characterId: "c1",
        },
        {}
      )
    ).toBeNull()
  })
})

describe("sameDraftValue", () => {
  it("ignores key order and keys set to undefined", () => {
    expect(
      sameDraftValue({ presetId: "minimal", autonomy: undefined }, { presetId: "minimal" })
    ).toBe(true)
    expect(
      sameDraftValue(
        { kind: "cognia", binding: { providerId: "anthropic", modelId: "m" } },
        { binding: { modelId: "m", providerId: "anthropic" }, kind: "cognia" }
      )
    ).toBe(true)
  })

  it("tells different values apart, and a value from none", () => {
    expect(sameDraftValue({ presetId: "minimal" }, { presetId: "standard" })).toBe(false)
    expect(sameDraftValue({ kind: "native" }, undefined)).toBe(false)
  })
})

describe("newChatDraftLane", () => {
  const CODEX = { kind: "external", agentId: "codex" } as const
  const CLAUDE_CODE = { kind: "builtin", engine: "claude-agent-sdk" } as const

  it("is the person's engine pick over the draft character's runtime", () => {
    expect(newChatDraftLane({ runtimeRef: CLAUDE_CODE, characterRuntimeRef: CODEX })).toEqual(
      CLAUDE_CODE
    )
    expect(newChatDraftLane({ characterId: "c1", characterRuntimeRef: CODEX })).toEqual(CODEX)
  })

  it("decides nothing when neither names a lane", () => {
    expect(newChatDraftLane({ characterId: "c1" })).toBeUndefined()
  })
})

describe("the draft character's runtime", () => {
  it("never reaches the new row: the first send applies the character's default itself", () => {
    expect(
      newChatDraftRowPatch(
        { characterId: "c1", characterRuntimeRef: { kind: "external", agentId: "codex" } },
        {}
      )
    ).toBeNull()
  })
})
