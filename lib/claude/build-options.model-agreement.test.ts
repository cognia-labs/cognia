/** @jest-environment jsdom */
/**
 * What the composer shows, what a conversation list and `/cost` name, and what
 * a turn is sent to are three readers of one choice. Each case is one state of
 * the real settings row and the real conversation, read by all three.
 */
import "fake-indexeddb/auto"

import { renderHook } from "@testing-library/react"

import { useComposerModel } from "@/hooks/chat/use-composer-model"
import { builtinRuntimeRef } from "@/lib/ai/agent/runtime-catalog/types"
import { __resetProviderSignInsForTesting } from "@/lib/ai/provider-availability"
import { sessionModelNow } from "@/lib/chat/session-model-now"
import { createPreset, setDefaultPreset } from "@/lib/db/prompt-presets"
import { getDb } from "@/lib/db/schema"
import { createSession, updateSession } from "@/lib/db/sessions"
import { getSettings, saveSettings } from "@/lib/db/settings"
import { useAgentRuntimeStore } from "@/stores/agent/agent-runtime-store"
import { useCustomModeStore } from "@/stores/agent/custom-mode-store"
import { resetNewChatDraft } from "@/stores/chat/new-chat-draft-store"
import { useProjectStore } from "@/stores/project/project-store"
import { useSettingsStore } from "@/stores/settings"
import { DEFAULT_AUTO_ROUTING } from "@cognia/plugin-contract/types/routing/tool-route"
import type { AppSettings, Character, ChatSession } from "@cognia/agent-config-types"

import { resolveSendOptions } from "./build-options"

let mockCharacter: Partial<Character> | undefined
let mockPresets: unknown[] = []
jest.mock("@/lib/data-hooks/context", () => ({
  useOptionalCharacter: (id: string | undefined) => (id ? mockCharacter : undefined),
  useOptionalPresets: () => mockPresets,
}))
jest.mock("@/lib/db/characters", () => ({
  ...jest.requireActual("@/lib/db/characters"),
  resolveCharacterById: async () => mockCharacter,
}))

const off = { providerId: "anthropic", enabled: false, defaultModel: "" }
const keyed = (providerId: string, enabledModels: string[], over: object = {}) => ({
  providerId,
  enabled: true,
  apiKey: "sk-test",
  defaultModel: enabledModels[0],
  enabledModels,
  ...over,
})
const relay = (id: string, models: string[], over: object = {}) => ({
  id,
  name: id,
  isCustom: true,
  enabled: true,
  protocol: "openai",
  apiProtocol: "openai",
  baseURL: `https://${id}.example/v1`,
  apiKey: "sk-relay",
  customModels: models,
  models,
  defaultModel: models[0],
  ...over,
})
const openai = keyed("openai", ["gpt-4o", "gpt-4o-mini"])
const groq = keyed("groq", ["llama-3.3-70b-versatile"])
const autoByDefault = {
  ...DEFAULT_AUTO_ROUTING,
  enabled: true,
  defaultSelection: "auto" as const,
}

interface Case {
  name: string
  settings: object
  character?: Partial<Character>
  preset?: { model: string; providerId?: string }
  /** The agent mode the conversation is in. */
  mode?: object
  /** What the user picked in the conversation. */
  picked?: Partial<ChatSession>
  runs: { provider: string; model: string }
}

const cases: Case[] = [
  {
    name: "the only provider with a key, with no default saved",
    settings: { providerSettings: { anthropic: off, openai } },
    runs: { provider: "openai", model: "gpt-4o" },
  },
  {
    name: "the only provider with a key, when it is the user's own",
    settings: { providerSettings: { anthropic: off }, customProviders: [relay("relay", ["m-1"])] },
    runs: { provider: "relay", model: "m-1" },
  },
  {
    name: "the saved default",
    settings: {
      defaultProvider: "openai",
      defaultModel: "gpt-4o-mini",
      providerSettings: { anthropic: off, openai, groq },
    },
    runs: { provider: "openai", model: "gpt-4o-mini" },
  },
  {
    name: "a saved default this device has no provider for",
    settings: {
      defaultProvider: "relay-on-another-device",
      defaultModel: "m-1",
      providerSettings: { anthropic: off, openai },
    },
    runs: { provider: "openai", model: "gpt-4o" },
  },
  {
    name: "an agent's own model, while the app default is Auto",
    settings: {
      autoRouting: autoByDefault,
      defaultProvider: "openai",
      defaultModel: "gpt-4o",
      providerSettings: { anthropic: off, openai, groq },
    },
    character: { model: "llama-3.3-70b-versatile", providerId: "groq" },
    runs: { provider: "groq", model: "llama-3.3-70b-versatile" },
  },
  {
    name: "an agent's model stored without its provider",
    settings: {
      defaultProvider: "openai",
      defaultModel: "gpt-4o",
      providerSettings: { anthropic: off, openai, groq },
    },
    character: { model: "llama-3.3-70b-versatile" },
    runs: { provider: "groq", model: "llama-3.3-70b-versatile" },
  },
  {
    name: "an agent's provider without a model",
    settings: {
      defaultProvider: "openai",
      defaultModel: "gpt-4o",
      providerSettings: { anthropic: off, openai, groq },
    },
    character: { providerId: "groq" },
    runs: { provider: "groq", model: "llama-3.3-70b-versatile" },
  },
  {
    name: "a provider of the user's own with a model list and no default",
    settings: {
      defaultProvider: "openai",
      defaultModel: "gpt-4o",
      providerSettings: { anthropic: off, openai },
      customProviders: [relay("lab", ["lab-a", "lab-b"], { defaultModel: "" })],
    },
    character: { providerId: "lab" },
    runs: { provider: "lab", model: "lab-a" },
  },
  {
    name: "a saved provider without a model",
    settings: { defaultProvider: "openai", providerSettings: { anthropic: off, openai, groq } },
    runs: { provider: "openai", model: "gpt-4o" },
  },
  {
    name: "the mode's pair over the agent's",
    settings: {
      defaultProvider: "openai",
      defaultModel: "gpt-4o",
      providerSettings: { anthropic: off, openai, groq },
      customProviders: [relay("relay", ["gpt-4o-mini"])],
    },
    character: { model: "llama-3.3-70b-versatile", providerId: "groq" },
    mode: { modelOverride: "gpt-4o-mini", providerOverride: "relay" },
    runs: { provider: "relay", model: "gpt-4o-mini" },
  },
  {
    name: "a model whose name an alias shares",
    settings: {
      defaultProvider: "openai",
      defaultModel: "gpt-4o-mini",
      providerSettings: { anthropic: off, openai, groq },
      modelMappings: [
        {
          id: "m",
          alias: "gpt-4o",
          enabled: true,
          providers: [{ providerId: "groq", modelId: "llama-3.3-70b-versatile" }],
        },
      ],
    },
    picked: { model: "gpt-4o", providerOverride: "openai" },
    runs: { provider: "openai", model: "gpt-4o" },
  },
  {
    name: "the default preset's pair, where the app has no default",
    settings: {
      providerSettings: { anthropic: off },
      customProviders: [relay("relay-a", ["shared"]), relay("relay-b", ["shared"])],
    },
    preset: { model: "shared", providerId: "relay-b" },
    runs: { provider: "relay-b", model: "shared" },
  },
  {
    name: "the conversation's own pick over everything",
    settings: {
      autoRouting: autoByDefault,
      defaultProvider: "openai",
      defaultModel: "gpt-4o",
      providerSettings: { anthropic: off, openai, groq },
    },
    character: { model: "llama-3.3-70b-versatile", providerId: "groq" },
    picked: { model: "gpt-4o-mini", providerOverride: "openai" },
    runs: { provider: "openai", model: "gpt-4o-mini" },
  },
  {
    name: "a conversation left on Auto after Auto was switched off",
    settings: {
      autoRouting: { ...autoByDefault, enabled: false },
      defaultProvider: "openai",
      defaultModel: "gpt-4o",
      providerSettings: { anthropic: off, openai, groq },
    },
    picked: { model: "auto" },
    runs: { provider: "openai", model: "gpt-4o" },
  },
  {
    name: "a model the user has since turned off, still picked by hand",
    settings: {
      defaultProvider: "openai",
      defaultModel: "gpt-4o",
      providerSettings: { anthropic: off, openai: keyed("openai", ["gpt-4o"]) },
    },
    picked: { model: "gpt-4o-mini", providerOverride: "openai" },
    runs: { provider: "openai", model: "gpt-4o-mini" },
  },
]

async function open(input: Omit<Case, "name" | "runs">) {
  mockCharacter = input.character && { id: "ada", name: "Ada", ...input.character }
  await saveSettings(input.settings as Partial<AppSettings>)
  if (input.preset) {
    const preset = await createPreset({ name: "Everyday", content: "p", ...input.preset })
    await setDefaultPreset(preset.id)
    mockPresets = await getDb().promptPresets.toArray()
  }
  const appSettings = await getSettings()
  useSettingsStore.setState({ settings: appSettings } as never)
  const composer = (session: ChatSession | null) => {
    const { result, unmount } = renderHook(() => useComposerModel(session))
    const { provider, modelId, autoRequested, unconfigured } = result.current
    unmount()
    return { provider, model: modelId, auto: Boolean(autoRequested), unconfigured }
  }
  if (input.mode) {
    useCustomModeStore.setState({
      customModes: {
        careful: { id: "careful", type: "custom", name: "Careful", tools: [], ...input.mode },
      } as never,
    })
    useAgentRuntimeStore.setState({
      runtimeRef: builtinRuntimeRef("ai-sdk"),
      defaultComposition: { presetId: "careful" },
    })
  }
  const session = await createSession(input.character ? { characterId: "ada" } : {})
  if (input.picked) await updateSession(session.id, input.picked)
  const row = (await getDb().sessions.get(session.id)) as ChatSession
  return {
    appSettings,
    welcome: input.character || input.picked ? undefined : composer(null),
    composer: composer(row),
    list: await sessionModelNow(row.id),
    send: () =>
      resolveSendOptions({ session: row, character: mockCharacter, appSettings } as never),
  }
}

beforeEach(async () => {
  const db = getDb()
  await Promise.all([db.settings.clear(), db.sessions.clear(), db.promptPresets.clear()])
  __resetProviderSignInsForTesting()
  resetNewChatDraft()
  useProjectStore.setState({ projects: [], activeProjectId: null })
  useCustomModeStore.setState({ customModes: {} })
  useAgentRuntimeStore.setState({
    runtimeRef: builtinRuntimeRef("claude-agent-sdk"),
    defaultComposition: { presetId: "standard" },
  })
  mockCharacter = undefined
  mockPresets = []
})

it.each(cases)("shows, lists and sends $name", async ({ runs, ...input }) => {
  const read = await open(input)
  expect(read.composer).toMatchObject({ ...runs, auto: false })
  if (read.welcome) expect(read.welcome).toMatchObject({ ...runs, auto: false })
  expect(read.list).toMatchObject({ providerId: runs.provider, modelId: runs.model })
  const options = await read.send()
  expect({ provider: options.provider, model: options.model }).toEqual(runs)
  expect(options.providerCredentials?.apiKey).toBeTruthy()
})

it("asks for a choice, and sends nothing, when several providers are ready and none is the default", async () => {
  const read = await open({ settings: { providerSettings: { anthropic: off, openai, groq } } })
  expect(read.welcome?.unconfigured).toBe(true)
  expect(read.composer.unconfigured).toBe(true)
  expect(read.list).toEqual({ lane: "builtin" })
  await expect(read.send()).rejects.toMatchObject({ nextAction: "select_default_model" })
})

it("leaves a turn to Claude Code's own login only while nothing is set up and Anthropic is on", async () => {
  const read = await open({ settings: {} })
  expect(read.composer.unconfigured).toBe(true)
  await expect(read.send()).resolves.toMatchObject({ provider: "anthropic" })
  const without = await open({ settings: { providerSettings: { anthropic: off } } })
  await expect(without.send()).rejects.toMatchObject({ nextAction: "select_default_model" })
})

it("lets Auto choose in the composer, the list and the turn", async () => {
  const read = await open({
    settings: {
      autoRouting: autoByDefault,
      defaultProvider: "openai",
      defaultModel: "gpt-4o",
      providerSettings: { anthropic: off, openai, groq },
    },
  })
  expect(read.welcome?.auto).toBe(true)
  expect(read.composer.auto).toBe(true)
  expect(read.list).toMatchObject({ modelId: "auto" })
  const options = await read.send()
  expect({ provider: options.provider, model: options.model }).toEqual({
    provider: options.routingPlan?.selected.providerId,
    model: options.routingPlan?.selected.modelId,
  })
  expect(["openai", "groq"]).toContain(options.provider)
})
