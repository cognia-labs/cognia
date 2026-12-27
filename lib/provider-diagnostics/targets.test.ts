import type { AppSettings } from "@cognia/agent-config-types"
import { resolveModelMetadata } from "@cognia/provider-routing/provider-model-catalog"

import { runProviderTextBenchmark } from "./benchmark"
import type { ProviderDiagnosticError } from "./error"
import {
  resolveProviderDiagnosticTargets,
  type ResolveProviderDiagnosticTargetsInput,
} from "./targets"

jest.mock("@/lib/router-fusion/gate/current-settings", () => ({
  currentRouterFusionGateSettings: async () => null,
}))

const settingsWith = (parts: Record<string, unknown>) => parts as unknown as AppSettings

const OFFICIAL = "https://api.openai.com/v1"
const RELAY = "https://relay.example/v1"

const openai = (row: Record<string, unknown> = {}) =>
  settingsWith({
    providerSettings: {
      openai: { providerId: "openai", enabled: true, apiKey: "sk-own", ...row },
    },
  })

const custom = (row: Record<string, unknown>) =>
  settingsWith({
    customProviders: [
      {
        id: "mine",
        name: "Mine",
        apiKey: "sk-mine",
        customModels: ["m"],
        defaultModel: "m",
        ...row,
      },
    ],
  })

const targetsOf = (input: Partial<ResolveProviderDiagnosticTargetsInput>) =>
  resolveProviderDiagnosticTargets({
    providerId: "openai",
    modelIds: ["gpt-5.4"],
    capability: "text-generation",
    appSettings: openai(),
    ...input,
  })

const codeOf = (run: Promise<unknown>) =>
  run.then(
    () => "resolved",
    (error: ProviderDiagnosticError) => error.code
  )

describe("which targets a selection makes", () => {
  it("tests what a chat uses when nothing was chosen", async () => {
    const [target, ...rest] = await targetsOf({ appSettings: openai({ baseURL: RELAY }) })
    expect(rest).toEqual([])
    expect(target).toEqual(
      expect.objectContaining({ endpoint: RELAY, credentialId: "chat", modelId: "gpt-5.4" })
    )
    expect(target.credentials).toEqual(
      expect.objectContaining({ apiKey: "sk-own", baseURL: RELAY })
    )
  })

  it("makes one per key, address and model, and names no secret or address in the id", async () => {
    const targets = await targetsOf({
      appSettings: openai({ apiKeys: ["sk-pool-a", "sk-pool-b"], baseURL: RELAY }),
      credentialIds: ["saved", "pool:1"],
      endpoints: [RELAY, "https://relay.example/v2"],
      modelIds: ["gpt-5.4", "gpt-5.4-mini"],
    })
    expect(targets).toHaveLength(8)
    expect(new Set(targets.map((target) => target.id)).size).toBe(8)
    expect(targets.at(-1)!.credentials.apiKey).toBe("sk-pool-b")
    const recorded = JSON.stringify(
      targets.map(({ id, credentialFingerprint }) => ({ id, credentialFingerprint }))
    )
    expect(recorded).not.toContain("sk-")
    expect(recorded).not.toContain("relay.example")
  })

  it("keeps a probe apart from a run of the default model", async () => {
    const [probe] = await targetsOf({ capability: "probe", modelIds: [] })
    const [text] = await targetsOf({})
    expect(probe.modelId).toBeUndefined()
    expect(probe.id).not.toBe(text.id)
  })

  it("falls back to the provider's default model, and says when it has none", async () => {
    const [target] = await targetsOf({
      providerId: "mine",
      modelIds: [],
      appSettings: custom({ baseURL: RELAY }),
    })
    expect(target.modelId).toBe("m")
    await expect(
      codeOf(
        targetsOf({
          providerId: "mine",
          modelIds: [],
          appSettings: custom({ baseURL: RELAY, customModels: [], defaultModel: undefined }),
        })
      )
    ).resolves.toBe("no-model")
  })
})

describe("where the key is sent", () => {
  it("only asks another address whether it answers, without the key or its headers", async () => {
    const [own, other] = await targetsOf({
      capability: "probe",
      appSettings: openai({ customHeaders: { Authorization: "Bearer sk-header", "X-Org": "me" } }),
      endpoints: [OFFICIAL, RELAY],
    })
    expect(own.withoutKey).toBeUndefined()
    expect(own.credentials.apiKey).toBe("sk-own")
    expect(other.withoutKey).toBe(true)
    expect(other.credentials).toEqual({ protocol: own.credentials.protocol, baseURL: RELAY })
    expect(other.credentialFingerprint).toBe("credential:openai:none")
  })

  it("refuses a run that would need the key at another address", async () => {
    await expect(codeOf(targetsOf({ endpoints: [OFFICIAL, RELAY] }))).resolves.toBe(
      "key-for-other-address"
    )
    await expect(
      codeOf(targetsOf({ capability: "embedding", endpoints: ["http://api.openai.com/v1"] }))
    ).resolves.toBe("key-for-other-address")
  })

  it("tests any address when there is no key to give away", async () => {
    const targets = await targetsOf({
      providerId: "ollama",
      modelIds: ["llama3"],
      appSettings: settingsWith({
        providerSettings: { ollama: { providerId: "ollama", enabled: true } },
      }),
      endpoints: ["http://127.0.0.1:11434", "http://gpu.local:11434"],
    })
    expect(targets.map((target) => target.endpoint)).toEqual([
      "http://127.0.0.1:11434/v1",
      "http://gpu.local:11434/v1",
    ])
    expect(targets.some((target) => target.withoutKey)).toBe(false)
  })
})

describe("what a run costs", () => {
  it("uses the price the rest of the app shows", async () => {
    const settings = openai()
    const shown = resolveModelMetadata("openai", "gpt-5.4", settings).pricing
    const [target] = await targetsOf({ appSettings: settings })
    expect(target.price).toEqual(
      expect.objectContaining({
        inputPerMillionUsd: shown?.promptPer1M,
        outputPerMillionUsd: shown?.completionPer1M,
      })
    )
    expect(target.estimatedMaxCostUsd).toBeGreaterThan(0)
    expect(target.billable).toBe(true)
  })

  it("uses the price the person entered over the catalog's", async () => {
    const [target] = await targetsOf({
      providerId: "mine",
      modelIds: ["m"],
      appSettings: custom({
        baseURL: RELAY,
        customModelMetadata: {
          m: { id: "m", pricing: { promptPer1M: 100, completionPer1M: 200 } },
        },
      }),
    })
    expect(target.price).toEqual(
      expect.objectContaining({ inputPerMillionUsd: 100, outputPerMillionUsd: 200 })
    )
  })

  it("bounds the estimate by the output a benchmark may produce, in one request", async () => {
    const [target] = await targetsOf({})
    const sent: Array<{ maxOutputTokens: number; maxRetries: number }> = []
    await runProviderTextBenchmark(
      {
        deployment: { providerId: "openai", modelId: "gpt-5.4" },
        // More than a benchmark may ever ask for.
        maxOutputTokens: 100_000,
      },
      {
        streamTextImpl: (options) => {
          sent.push(options)
          return {
            finishReason: "stop",
            textStream: (async function* () {
              yield "PONG"
            })(),
            usage: { inputTokens: 1, outputTokens: 1 },
          }
        },
      }
    )
    expect(sent).toHaveLength(1)
    expect(sent[0].maxRetries).toBe(0)
    expect(target.estimatedMaxCostUsd).toBeGreaterThanOrEqual(
      (sent[0].maxOutputTokens * target.price!.outputPerMillionUsd) / 1_000_000
    )
  })

  it("does not call an unknown price free", async () => {
    const [target] = await targetsOf({
      providerId: "mine",
      modelIds: ["never-priced-model"],
      appSettings: custom({ baseURL: RELAY }),
    })
    expect(target.price).toBeUndefined()
    expect(target.estimatedMaxCostUsd).toBeUndefined()
    expect(target.billable).toBe(true)
  })

  it("charges nothing for a probe or for a model on this machine", async () => {
    const [probe] = await targetsOf({ capability: "probe" })
    expect(probe).toEqual(expect.objectContaining({ billable: false, estimatedMaxCostUsd: 0 }))

    const [local] = await targetsOf({
      providerId: "mine",
      modelIds: ["never-priced-model"],
      appSettings: custom({ baseURL: "http://127.0.0.1:8080/v1" }),
    })
    expect(local).toEqual(expect.objectContaining({ billable: false, estimatedMaxCostUsd: 0 }))
  })
})
