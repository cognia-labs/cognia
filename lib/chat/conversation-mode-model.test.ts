/** @jest-environment jsdom */

import { builtinRuntimeRef } from "@/lib/ai/agent/runtime-catalog/types"
import { useAgentRuntimeStore } from "@/stores/agent/agent-runtime-store"
import { useCustomModeStore } from "@/stores/agent/custom-mode-store"
import { resolveTurnAgentMode } from "@/lib/agent/composition/turn-agent-mode"

jest.mock("@/lib/agent/composition/turn-agent-mode", () => {
  const actual = jest.requireActual("@/lib/agent/composition/turn-agent-mode")
  return { ...actual, resolveTurnAgentMode: jest.fn(actual.resolveTurnAgentMode) }
})

import { conversationModeModel, createModeModelReader } from "./conversation-mode-model"

const mode = (id: string, over: Record<string, unknown>) => ({
  id,
  type: "custom",
  name: id,
  description: "",
  icon: "Sparkles",
  systemPrompt: "",
  tools: [],
  isBuiltIn: false,
  createdAt: new Date(0),
  updatedAt: new Date(0),
  ...over,
})

const reset = () => {
  useAgentRuntimeStore.setState({
    defaultComposition: { presetId: "standard" },
    sessionCompositions: {},
  })
  useCustomModeStore.setState({ customModes: {} })
}

beforeEach(() => {
  reset()
  useCustomModeStore.setState({
    customModes: {
      reviewer: mode("reviewer", { modelOverride: "gpt-5.5", providerOverride: "openrouter" }),
      plain: mode("plain", {}),
    } as never,
  })
})
afterAll(reset)

const claudeCode = builtinRuntimeRef("claude-agent-sdk")
const aiSdk = builtinRuntimeRef("ai-sdk")
const direct = { kind: "direct" as const }

describe("conversationModeModel", () => {
  const read = (over: Partial<Parameters<typeof conversationModeModel>[0]> = {}) =>
    conversationModeModel({
      session: direct,
      runtimeRef: aiSdk,
      composition: { presetId: "reviewer" },
      settings: null,
      ...over,
    })

  it("brings the mode's model with the provider it was picked under", () => {
    expect(read()).toEqual({ model: "gpt-5.5", provider: "openrouter" })
  })

  it("brings nothing for a mode without a model", () => {
    expect(read({ composition: { presetId: "plain" } })).toBeUndefined()
    expect(read({ composition: { presetId: "standard" } })).toBeUndefined()
  })

  it("brings nothing while Claude Code runs the thread in an engine mode of its own", () => {
    const pure = { kind: "direct" as const, engineMode: "pure" as const }
    expect(read({ runtimeRef: claudeCode, session: pure })).toBeUndefined()
    expect(read({ runtimeRef: aiSdk, session: pure })).toEqual({
      model: "gpt-5.5",
      provider: "openrouter",
    })
  })
})

describe("createModeModelReader", () => {
  it("reads each conversation's own composition, then the app default", () => {
    useAgentRuntimeStore.setState({ sessionCompositions: { s2: { presetId: "reviewer" } } })
    const read = createModeModelReader(null)
    expect(read({ id: "s1", ...direct, composition: { presetId: "reviewer" } }, aiSdk)).toEqual({
      model: "gpt-5.5",
      provider: "openrouter",
    })
    expect(read({ id: "s2", ...direct }, aiSdk)?.model).toBe("gpt-5.5")
    expect(read({ id: "s3", ...direct }, aiSdk)).toBeUndefined()
  })

  it("looks a mode up once for a whole list", () => {
    const lookUp = jest.mocked(resolveTurnAgentMode).mockClear()
    const read = createModeModelReader(null)
    for (let row = 0; row < 50; row++) {
      read({ id: `s${row}`, ...direct, composition: { presetId: "reviewer" } }, aiSdk)
    }
    expect(lookUp).toHaveBeenCalledTimes(1)
  })
})
