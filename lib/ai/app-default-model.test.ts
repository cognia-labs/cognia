import {
  externalAgentAppDefault,
  providerOfChoice,
  resolveAppDefaultModel,
  resolveEffectiveBuiltInModelSelection,
  type EffectiveBuiltInModelSelectionInput,
} from "./app-default-model"
import type { AppSettings } from "@cognia/agent-config-types"
import { externalAgentProviderId } from "@/lib/ai/agent/external/session/session-models"
import {
  resetRemoteHostKeysForTests,
  setRemoteHostKeyedProviders,
} from "@/lib/host-secrets/remote-host-keys"

const PI = externalAgentProviderId("pi-rpc")
const AGENT_MODEL = "commandcode/meta/muse-spark-1.3-contributor"

describe("resolveAppDefaultModel", () => {
  it("passes an ordinary provider default straight through", () => {
    expect(resolveAppDefaultModel({ defaultModel: "gpt-4.1", defaultProvider: "openai" })).toEqual({
      model: "gpt-4.1",
      provider: "openai",
    })
  })

  it("treats a blank model as unset rather than as an empty id", () => {
    expect(resolveAppDefaultModel({ defaultModel: "   ", defaultProvider: "openai" })).toEqual({
      model: undefined,
      provider: "openai",
    })
  })

  it("resolves an agent-owned default away on the provider lane", () => {
    // The reported bug: the Built-in Agent Runtime page rendered this model id
    // as the SDK sidecar's default even though no provider can serve it.
    expect(resolveAppDefaultModel({ defaultModel: AGENT_MODEL, defaultProvider: PI })).toEqual({
      model: undefined,
      provider: undefined,
    })
  })

  it("returns the model to the agent that owns it", () => {
    expect(
      resolveAppDefaultModel(
        { defaultModel: AGENT_MODEL, defaultProvider: PI },
        { forExternalAgentId: "pi-rpc" }
      )
    ).toEqual({ model: AGENT_MODEL, provider: undefined })
  })

  it("never hands the marker back as a provider id", () => {
    const resolved = resolveAppDefaultModel(
      { defaultModel: AGENT_MODEL, defaultProvider: PI },
      { forExternalAgentId: "pi-rpc" }
    )
    expect(resolved.provider).toBeUndefined()
  })

  it("withholds one agent's model from a different agent", () => {
    expect(
      resolveAppDefaultModel(
        { defaultModel: AGENT_MODEL, defaultProvider: PI },
        { forExternalAgentId: "codex" }
      )
    ).toEqual({ model: undefined, provider: undefined })
  })

  it("withholds a legacy unscoped marker from every agent", () => {
    // It names no agent, so nothing can prove the model was ever offered.
    expect(
      resolveAppDefaultModel(
        { defaultModel: AGENT_MODEL, defaultProvider: "cognia:external-agent" },
        { forExternalAgentId: "pi-rpc" }
      )
    ).toEqual({ model: undefined, provider: undefined })
  })

  it("round-trips an agent id that needed encoding in the marker", () => {
    const weird = externalAgentProviderId("my agent/1")
    expect(
      resolveAppDefaultModel(
        { defaultModel: AGENT_MODEL, defaultProvider: weird },
        { forExternalAgentId: "my agent/1" }
      )
    ).toEqual({ model: AGENT_MODEL, provider: undefined })
  })
})

describe("externalAgentAppDefault", () => {
  it("is null for an ordinary provider default", () => {
    expect(
      externalAgentAppDefault({ defaultModel: "gpt-4.1", defaultProvider: "openai" })
    ).toBeNull()
  })

  it("names the agent holding the app-wide default", () => {
    expect(externalAgentAppDefault({ defaultModel: AGENT_MODEL, defaultProvider: PI })).toEqual({
      agentId: "pi-rpc",
      model: AGENT_MODEL,
      provider: PI,
    })
  })

  it("reports a marker with no model as a real state", () => {
    expect(externalAgentAppDefault({ defaultProvider: PI })).toEqual({
      agentId: "pi-rpc",
      model: undefined,
      provider: PI,
    })
  })

  it("reports the legacy unscoped marker with a null agent id", () => {
    expect(
      externalAgentAppDefault({
        defaultModel: AGENT_MODEL,
        defaultProvider: "cognia:external-agent",
      })
    ).toEqual({ agentId: null, model: AGENT_MODEL, provider: "cognia:external-agent" })
  })
})

describe("resolveEffectiveBuiltInModelSelection", () => {
  it("gives Character model precedence over global defaultSelection: auto", () => {
    const res = resolveEffectiveBuiltInModelSelection({
      session: {},
      character: { model: "claude-sonnet-4-6", providerId: "anthropic" },
      appSettings: {
        defaultModel: "claude-haiku-4-5",
        defaultProvider: "anthropic",
        autoRouting: { enabled: true, defaultSelection: "auto" } as never,
      },
    })
    expect(res.autoRequested).toBe(false)
    expect(res.model).toBe("claude-sonnet-4-6")
    expect(res.provider).toBe("anthropic")
  })

  it("falls back to Character model when session retains 'auto' while Auto is disabled", () => {
    const res = resolveEffectiveBuiltInModelSelection({
      session: { model: "auto" },
      character: { model: "claude-sonnet-4-6", providerId: "anthropic" },
      appSettings: {
        defaultModel: "claude-haiku-4-5",
        defaultProvider: "anthropic",
        autoRouting: { enabled: false, defaultSelection: "auto" } as never,
      },
    })
    expect(res.autoRequested).toBe(false)
    expect(res.sessionModel).toBeUndefined()
    expect(res.model).toBe("claude-sonnet-4-6")
  })

  it("never pairs a pinned character provider with another provider's app default model or global Auto", () => {
    const res = resolveEffectiveBuiltInModelSelection({
      session: {},
      character: { providerId: "openai" },
      appSettings: {
        defaultModel: "claude-sonnet-4-6",
        defaultProvider: "anthropic",
        autoRouting: { enabled: true, defaultSelection: "auto" } as never,
      },
    })
    expect(res.provider).toBe("openai")
    expect(res.autoRequested).toBe(false)
    expect(res.model).toBeUndefined()
  })

  it("does not inherit appDefault.model when defaultProvider is omitted (implicit anthropic) and character pins another provider", () => {
    const res = resolveEffectiveBuiltInModelSelection({
      session: {},
      character: { providerId: "openai" },
      appSettings: {
        defaultModel: "claude-sonnet-4-6",
      },
    })
    expect(res.provider).toBe("openai")
    expect(res.model).toBeUndefined()
  })

  it("treats a bot's own provider as an explicit provider pin", () => {
    const res = resolveEffectiveBuiltInModelSelection({
      session: {},
      character: {},
      inherited: [{ provider: "openai" }],
      appSettings: {
        defaultModel: "claude-sonnet-4-6",
        defaultProvider: "anthropic",
        autoRouting: { enabled: true, defaultSelection: "auto" } as never,
      },
    })
    expect(res.provider).toBe("openai")
    expect(res.autoRequested).toBe(false)
    expect(res.model).toBeUndefined()
  })

  it("still inherits the app default model when the pinned provider matches the app default provider", () => {
    const res = resolveEffectiveBuiltInModelSelection({
      session: {},
      character: { providerId: "anthropic" },
      appSettings: {
        defaultModel: "claude-sonnet-4-6",
        defaultProvider: "anthropic",
      },
    })
    expect(res.provider).toBe("anthropic")
    expect(res.model).toBe("claude-sonnet-4-6")
  })

  it("derives soleEligibleDefault in memory when defaultProvider is unset", () => {
    const res = resolveEffectiveBuiltInModelSelection({
      session: {},
      appSettings: {},
      soleEligibleDefault: { provider: "openai", model: "gpt-6.1-sol" },
      unsetDefaultRuns: true,
    })
    expect(res.provider).toBe("openai")
    expect(res.model).toBe("gpt-6.1-sol")
    expect(res.unconfigured).toBeUndefined()
  })

  it("marks selection unconfigured instead of inventing Claude when zero providers are ready", () => {
    const res = resolveEffectiveBuiltInModelSelection({
      session: {},
      appSettings: {},
      soleEligibleDefault: null,
      unsetDefaultRuns: false,
    })
    expect(res.unconfigured).toBe(true)
    expect(res.model).toBeUndefined()
  })

  describe("a synced default whose provider this device does not have", () => {
    const synced = { defaultProvider: "relay-on-the-laptop", defaultModel: "relay-large" }
    const only = { provider: "openai", model: "gpt-4.1" }

    it("counts as no default", () => {
      const res = resolveEffectiveBuiltInModelSelection({
        appSettings: synced,
        soleEligibleDefault: only,
      })
      expect(res).toMatchObject({ ...only, appDefault: {} })
      expect(
        resolveEffectiveBuiltInModelSelection({
          appSettings: synced,
          soleEligibleDefault: null,
          unsetDefaultRuns: false,
        }).unconfigured
      ).toBe(true)
    })

    it("counts as none for every reader of the default, and stays stored", () => {
      expect(resolveAppDefaultModel(synced)).toEqual({ model: undefined, provider: undefined })
      expect(
        resolveAppDefaultModel({
          ...synced,
          customProviders: [{ id: synced.defaultProvider } as never],
        })
      ).toEqual({ model: synced.defaultModel, provider: synced.defaultProvider })
    })

    it("holds where the provider is", () => {
      const here = (sources: Partial<AppSettings>, provider = synced.defaultProvider) =>
        resolveEffectiveBuiltInModelSelection({
          appSettings: { ...synced, defaultProvider: provider, ...sources },
          soleEligibleDefault: only,
        }).provider
      const relay = { id: synced.defaultProvider, isCustom: true } as never
      expect(here({ customProviders: [relay] })).toBe(synced.defaultProvider)
      expect(here({}, "groq")).toBe("groq")
      expect(here({}, "codex")).toBe("codex")
      // Its plugin may not have started yet.
      expect(here({}, "some-plugin:relay")).toBe("some-plugin:relay")

      setRemoteHostKeyedProviders("host", [synced.defaultProvider])
      expect(here({})).toBe(synced.defaultProvider)
      resetRemoteHostKeysForTests()
    })
  })

  describe("which source decides", () => {
    const settings = {
      defaultModel: "gpt-4o",
      defaultProvider: "openai",
      providerSettings: {
        openai: { providerId: "openai", enabled: true, defaultModel: "" },
        groq: {
          providerId: "groq",
          enabled: true,
          defaultModel: "",
          enabledModels: ["shared", "groq-only"],
        },
        mistral: {
          providerId: "mistral",
          enabled: true,
          defaultModel: "",
          enabledModels: ["shared"],
        },
      },
    }
    const pairOf = (
      input: Omit<Parameters<typeof resolveEffectiveBuiltInModelSelection>[0], "appSettings">,
      appSettings: Parameters<
        typeof resolveEffectiveBuiltInModelSelection
      >[0]["appSettings"] = settings
    ) => {
      const { model, provider } = resolveEffectiveBuiltInModelSelection({ ...input, appSettings })
      return { model, provider }
    }
    const everySource = {
      overrides: [
        { model: "grant", provider: "groq" },
        { model: "channel", provider: "groq" },
      ],
      optimistic: { model: "clicked", provider: "groq" },
      session: { model: "saved", providerOverride: "groq" },
      inherited: [
        { model: "member", provider: "groq" },
        { model: "mode", provider: "groq" },
      ],
      character: { model: "persona", providerId: "groq" },
    }

    it("reads the agent's own execute model before its plain one", () => {
      const character = {
        model: "persona",
        providerId: "groq",
        modelRouting: { execute: "persona-now", plan: "persona-plan" },
      }
      expect(pairOf({ character })).toEqual({ model: "persona-now", provider: "groq" })
    })

    it("asks them from the run down to the app default", () => {
      const { overrides, optimistic, session, inherited, character } = everySource
      expect(pairOf(everySource).model).toBe("grant")
      expect(pairOf({ ...everySource, overrides: overrides.slice(1) }).model).toBe("channel")
      expect(pairOf({ optimistic, session, inherited, character }).model).toBe("clicked")
      expect(pairOf({ session, inherited, character }).model).toBe("saved")
      expect(pairOf({ inherited, character }).model).toBe("member")
      expect(pairOf({ inherited: inherited.slice(1), character }).model).toBe("mode")
      expect(pairOf({ character }).model).toBe("persona")
      expect(pairOf({})).toEqual({ model: "gpt-4o", provider: "openai" })
    })

    it("skips a source that names nothing", () => {
      expect(
        pairOf({
          overrides: [{ model: null, provider: null }],
          optimistic: null,
          session: { model: " " },
          inherited: [{}, { model: "groq-only" }],
        })
      ).toEqual({ model: "groq-only", provider: "groq" })
    })

    it("replaces the saved pick by the one on screen as a pair", () => {
      const session = { model: "shared", providerOverride: "groq" }
      expect(pairOf({ session, optimistic: { model: "shared", provider: "mistral" } })).toEqual({
        model: "shared",
        provider: "mistral",
      })
      // Going back to the default clears both halves of the saved pick.
      expect(pairOf({ session, optimistic: {} })).toEqual({ model: "gpt-4o", provider: "openai" })
    })

    it("sends a model without a provider to one that offers it, the default first", () => {
      expect(pairOf({ session: { model: "groq-only" } }).provider).toBe("groq")
      expect(pairOf({ session: { model: "shared" } }).provider).toBe("groq")
      expect(
        pairOf({ session: { model: "shared" } }, { ...settings, defaultProvider: "mistral" })
          .provider
      ).toBe("mistral")
      // A lower source that names a provider offering it comes before the default.
      expect(
        pairOf(
          { session: { model: "shared" }, character: { providerId: "groq" } },
          { ...settings, defaultProvider: "mistral" }
        ).provider
      ).toBe("groq")
    })

    it("leaves an id nobody lists on the provider the turn inherits", () => {
      expect(pairOf({ session: { model: "typed-by-hand" } })).toEqual({
        model: "typed-by-hand",
        provider: "openai",
      })
      expect(
        pairOf({ session: { model: "typed-by-hand" }, character: { providerId: "groq" } }).provider
      ).toBe("groq")
    })

    it("never fills a provider in with another provider's model", () => {
      const character = { model: "shared", providerId: "mistral" }
      expect(pairOf({ session: { providerOverride: "groq" }, character })).toEqual({
        model: undefined,
        provider: "groq",
      })
      expect(pairOf({ session: { providerOverride: "mistral" }, character })).toEqual({
        model: "shared",
        provider: "mistral",
      })
      expect(pairOf({ session: { providerOverride: "openai" }, character })).toEqual({
        model: "gpt-4o",
        provider: "openai",
      })
    })
  })

  describe("an alias", () => {
    const modelMappings = [
      { id: "m", alias: "gpt-4o", enabled: true, providers: [] },
      { id: "n", alias: "fast", enabled: true, providers: [] },
      { id: "o", alias: "slow", enabled: false, providers: [] },
    ] as never
    const appSettings = {
      defaultProvider: "openai",
      defaultModel: "gpt-4.1",
      providerSettings: { openai: { enabled: true, defaultModel: "" } } as never,
      modelMappings,
    }
    const alias = (session: { model?: string; providerOverride?: string }, over: object = {}) =>
      resolveEffectiveBuiltInModelSelection({
        session,
        appSettings: { ...appSettings, ...over },
      }).alias

    it("is a choice saved without a provider", () => {
      expect(alias({ model: "fast" })).toBe("fast")
      expect(alias({ model: "gpt-4o" })).toBe("gpt-4o")
      expect(alias({ model: "slow" })).toBeUndefined()
      expect(alias({})).toBeUndefined()
      expect(alias({}, { defaultModel: "fast", defaultProvider: undefined })).toBe("fast")
    })

    it("never takes over a model that was picked under its provider", () => {
      expect(alias({ model: "gpt-4o", providerOverride: "openai" })).toBeUndefined()
      expect(alias({ model: "fast", providerOverride: "openai" })).toBe("fast")
      expect(alias({}, { defaultModel: "gpt-4o" })).toBeUndefined()
    })
  })

  describe("Auto", () => {
    const auto = (enabled: boolean, defaultSelection: "auto" | "manual" = "manual") => ({
      defaultModel: "claude-sonnet-4-6",
      defaultProvider: "anthropic",
      autoRouting: { enabled, defaultSelection } as never,
    })

    it.each([
      ["an override", { overrides: [{ model: "auto" }] }],
      ["the pick on screen", { optimistic: { model: "auto" } }],
      ["the session", { session: { model: "auto" } }],
      ["a mode", { inherited: [{ model: "auto" }] }],
      ["the character", { character: { model: "auto" } }],
    ])("is what %s means by it, and nothing while Auto is off", (_name, input) => {
      const on = resolveEffectiveBuiltInModelSelection({ ...input, appSettings: auto(true) })
      expect(on).toMatchObject({ autoRequested: true, model: "auto" })
      const off = resolveEffectiveBuiltInModelSelection({ ...input, appSettings: auto(false) })
      expect(off).toMatchObject({ autoRequested: false, model: "claude-sonnet-4-6" })
    })

    it("is ignored as the stored app default while it is off", () => {
      const appSettings = { ...auto(false), defaultModel: "auto" }
      expect(resolveEffectiveBuiltInModelSelection({ appSettings }).model).toBeUndefined()
      expect(
        resolveEffectiveBuiltInModelSelection({ appSettings, autoEnablePending: true })
          .autoRequested
      ).toBe(true)
    })

    it("applies as the default only while nothing names a model or another provider", () => {
      const appSettings = auto(true, "auto")
      const requested = (
        input: Omit<Parameters<typeof resolveEffectiveBuiltInModelSelection>[0], "appSettings">
      ) => resolveEffectiveBuiltInModelSelection({ ...input, appSettings }).autoRequested
      expect(requested({})).toBe(true)
      expect(requested({ character: { providerId: "anthropic" } })).toBe(true)
      expect(requested({ character: { providerId: "openai" } })).toBe(false)
      expect(requested({ session: { model: "gpt-4o" } })).toBe(false)
      expect(requested({ externalRuntimeId: "codex" })).toBe(false)
    })
  })

  describe("without a saved default provider", () => {
    const row = (providerId: string, enabledModels: string[]) => ({
      providerId,
      enabled: true,
      defaultModel: "",
      enabledModels,
    })
    const providerSettings = { groq: row("groq", ["a", "b"]), mistral: row("mistral", ["b", "c"]) }

    it("sends a saved default model to a provider that offers it", () => {
      const pairOf = (defaultModel: string, provider: string) => {
        const res = resolveEffectiveBuiltInModelSelection({
          appSettings: { defaultModel, providerSettings },
          soleEligibleDefault: { provider, model: "derived" },
        })
        return { model: res.model, provider: res.provider }
      }
      expect(pairOf("b", "mistral")).toEqual({ model: "b", provider: "mistral" })
      expect(pairOf("a", "mistral")).toEqual({ model: "a", provider: "groq" })
      expect(pairOf("typed-by-hand", "mistral")).toEqual({
        model: "typed-by-hand",
        provider: "mistral",
      })
    })

    it("lets a saved provider win over the derived one", () => {
      const res = resolveEffectiveBuiltInModelSelection({
        appSettings: { defaultProvider: "groq", providerSettings },
        soleEligibleDefault: { provider: "mistral", model: "c" },
      })
      expect(res).toMatchObject({ provider: "groq", model: undefined })
    })

    it("is not called unconfigured before every provider has answered, or once something is named", () => {
      const unconfigured = (
        input: Omit<Parameters<typeof resolveEffectiveBuiltInModelSelection>[0], "appSettings">
      ) => resolveEffectiveBuiltInModelSelection({ appSettings: {}, ...input }).unconfigured
      expect(unconfigured({ unsetDefaultRuns: null })).toBeUndefined()
      expect(unconfigured({ unsetDefaultRuns: false, session: { model: "m" } })).toBeUndefined()
      expect(unconfigured({ unsetDefaultRuns: false, externalRuntimeId: "codex" })).toBeUndefined()
      expect(unconfigured({ unsetDefaultRuns: false })).toBe(true)
    })
  })
})

describe("providerOfChoice", () => {
  const relay = (id: string, models: string[]) => ({
    id,
    name: id,
    enabled: true,
    baseURL: "https://r.example",
    models,
  })
  const settings = {
    customProviders: [relay("first", ["shared"]), relay("second", ["shared", "fast"])],
    modelMappings: [{ id: "m", alias: "fast", providers: [], distribution: "priority" }],
  } as unknown as NonNullable<EffectiveBuiltInModelSelectionInput["appSettings"]>
  const providerOf = (
    choice: { model?: string; providerId?: string },
    device: Partial<Parameters<typeof providerOfChoice>[1]> = {}
  ) => providerOfChoice(choice, { appSettings: settings, ...device })

  it("answers the saved provider, whether it still offers the model or not", () => {
    expect(providerOf({ model: "gone", providerId: "second" })).toBe("second")
  })

  it("finds the one a turn would take for a model saved alone", () => {
    expect(providerOf({ model: "shared" })).toBe("first")
    expect(providerOf({ model: "shared" }, { needsSetup: new Set(["first"]) })).toBe("second")
    const appSettings = { ...settings, defaultProvider: "second" }
    expect(providerOf({ model: "shared" }, { appSettings })).toBe("second")
    // Nobody lists it, so a turn sends it to the default provider.
    expect(providerOf({ model: "nobody-has-it" }, { appSettings })).toBe("second")
  })

  it("answers none for a request to route", () => {
    expect(providerOf({ model: "auto", providerId: "first" })).toBeUndefined()
    expect(providerOf({ model: "fast", providerId: "first" })).toBeUndefined()
    expect(providerOf({ model: "fast", providerId: "second" })).toBe("second")
    expect(providerOf({})).toBeUndefined()
  })
})
