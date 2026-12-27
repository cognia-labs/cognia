import { buildModelInferenceParams, providerConcurrencyLimit } from "./inference-params"
import { COMMON_CONNECTION_PARAMETERS, getSchemaForProvider } from "./provider-parameter-schemas"

describe("buildModelInferenceParams", () => {
  it("omits unsupported sampling parameters without changing saved provider preferences", () => {
    const source = {
      inferenceDefaults: { temperature: 0.7, topP: 0.9, maxTokens: 800 },
      advancedParams: { topK: 40 },
    }
    const before = JSON.stringify(source)
    expect(
      buildModelInferenceParams(source, {
        modelConfig: { id: "claude-sonnet-5-5", supportsTemperature: false } as never,
      })
    ).toEqual({ maxOutputTokens: 800 })
    expect(JSON.stringify(source)).toBe(before)
  })
  it("returns undefined when nothing is configured", () => {
    expect(buildModelInferenceParams(undefined)).toBeUndefined()
    expect(buildModelInferenceParams({})).toBeUndefined()
    expect(
      buildModelInferenceParams({ inferenceDefaults: {}, connectionParams: {}, advancedParams: {} })
    ).toBeUndefined()
  })

  it("maps inference defaults to AI SDK v6 call-option names", () => {
    expect(
      buildModelInferenceParams({
        inferenceDefaults: {
          temperature: 0.5,
          maxTokens: 800,
          topP: 0.9,
          frequencyPenalty: 0.1,
          presencePenalty: 0.2,
        },
      })
    ).toEqual({
      temperature: 0.5,
      maxOutputTokens: 800,
      topP: 0.9,
      frequencyPenalty: 0.1,
      presencePenalty: 0.2,
    })
  })

  it("maps maxRetries from connection params and topK/seed/stopSequences from advanced params", () => {
    expect(
      buildModelInferenceParams({
        connectionParams: { maxRetries: 5 },
        advancedParams: { topK: 40, seed: 7, stopSequences: ["\n\n", "END"] },
      })
    ).toEqual({ maxRetries: 5, topK: 40, seed: 7, stopSequences: ["\n\n", "END"] })
  })

  it("reads the schema-namespaced keys the Parameters tab writes", () => {
    // The tab persists under the schema key ("connection.maxRetries",
    // and "openai.seed"); older rows use bare leaves. Both work.
    expect(
      buildModelInferenceParams({
        connectionParams: { "connection.maxRetries": 3 } as never,
        advancedParams: { "openai.seed": 11 },
      })
    ).toEqual({ maxRetries: 3, seed: 11 })
  })

  it("projects providerSpecificParams into providerOptions through the schema", () => {
    const schema = getSchemaForProvider("openai")
    const params = buildModelInferenceParams(
      {
        providerSpecificParams: { "openai.reasoningEffort": "high" },
        advancedParams: { "openai.store": false },
      },
      {
        providerId: "openai",
        schema,
        modelConfig: { id: "o3", name: "o3", supportsReasoning: true } as never,
      }
    )
    expect(params?.providerOptions?.openai).toEqual({ reasoningEffort: "high", store: false })
    // Without a schema nothing is projected (and no empty block is attached).
    expect(
      buildModelInferenceParams({ providerSpecificParams: { "openai.reasoningEffort": "high" } })
    ).toBeUndefined()
  })

  it("carries the chosen order of OpenRouter's providers, for OpenRouter alone", () => {
    const row = {
      openRouterSettings: {
        providerOrdering: { enabled: true, allowFallbacks: false, order: ["azure"] },
      },
    }
    expect(buildModelInferenceParams(row, { providerId: "openrouter" })?.providerOptions).toEqual({
      openrouter: { provider: { order: ["azure"], allow_fallbacks: false } },
    })
    expect(buildModelInferenceParams(row, { providerId: "groq" })).toBeUndefined()
  })

  it("reads the value the Parameters tab shows before one an older version stored", () => {
    expect(
      buildModelInferenceParams({
        connectionParams: { maxRetries: 5, "connection.maxRetries": 0 } as never,
      })
    ).toEqual({ maxRetries: 0 })
  })

  it("drops non-finite numbers and malformed advanced values", () => {
    expect(
      buildModelInferenceParams({
        inferenceDefaults: { temperature: Number.NaN, maxTokens: 100, topP: Infinity },
        advancedParams: { topK: "big", seed: 3, stopSequences: "nope" },
      })
    ).toEqual({ maxOutputTokens: 100, seed: 3 })
  })

  it("keeps temperature 0 (a meaningful value, not a missing one)", () => {
    expect(buildModelInferenceParams({ inferenceDefaults: { temperature: 0 } })).toEqual({
      temperature: 0,
    })
  })

  it("ignores an empty stopSequences array", () => {
    expect(buildModelInferenceParams({ advancedParams: { stopSequences: [] } })).toBeUndefined()
  })
})

describe("providerConcurrencyLimit", () => {
  // The key of the field in the Parameters tab, so a rename there fails here.
  const [field] = COMMON_CONNECTION_PARAMETERS.filter(({ key }) => /concurrent/i.test(key))

  it.each([
    ["the tab's own key", { [field.key]: 3 }, 3],
    ["the bare key of an older row", { concurrentLimit: 4 }, 4],
    ["both, as the tab shows it", { concurrentLimit: 4, [field.key]: 2 }, 2],
    ["zero, which is no limit", { [field.key]: 0 }, undefined],
    ["nothing", undefined, undefined],
  ])("reads %s", (_case, params, limit) => {
    expect(providerConcurrencyLimit(params as never)).toBe(limit)
  })
})
