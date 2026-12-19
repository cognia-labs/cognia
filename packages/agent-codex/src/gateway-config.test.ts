import { codexGatewayProfile } from "./gateway-config"
import type { GatewayLaunchContext } from "@cognia/agent-contracts/gateway-task"

it("projects the admitted route using only supplied facts and leaves its source config untouched", () => {
  const config = {
    id: "saved",
    name: "Agent",
    enabled: true,
    protocol: "acp",
    transport: "stdio",
    process: { command: "agent", env: {} },
    metadata: {},
  }
  const before = JSON.stringify(config)
  const context = {
    config,
    binding: { providerId: "test", modelId: "model" },
    taskId: "task",
    endpoint: "http://127.0.0.1:9999/v1",
    secret: "fixture-lease",
    model: "model",
    meta: { id: "model", contextLength: 32000, maxOutputTokens: 1000 },
    modelMetadataFor: (id: string) => ({ id }),
    reasoningEffortsFor: () => [],
    parseFrontmatter: (content: string) => ({ data: {}, body: content }),
  } as GatewayLaunchContext
  const projection = codexGatewayProfile.project(context)
  expect(projection.files).toEqual(expect.any(Object))
  expect(JSON.stringify(projection.files)).not.toContain("fixture-lease")
  expect(JSON.stringify(config)).toBe(before)
  expect(
    codexGatewayProfile.accepts(
      { ...config, network: { endpoint: "https://remote" } } as GatewayLaunchContext["config"],
      undefined
    )
  ).toBe(false)
})

it("rejects retired approval_policy=untrusted in CODEX_CONFIG and -c assignments, and exposes audio + ultra/persistent", () => {
  const baseConfig = {
    id: "saved",
    name: "Agent",
    enabled: true,
    protocol: "codex-app-server",
    transport: "stdio",
    process: {
      command: "codex",
      args: ["app-server"],
      env: { CODEX_CONFIG: JSON.stringify({ approval_policy: "untrusted" }) },
    },
    metadata: {},
  }
  const baseCtx = {
    config: baseConfig,
    entry: { runtimeId: "codex-app-server", protocol: "codex-app-server" },
    binding: { providerId: "test", modelId: "gpt-6.3-astra" },
    taskId: "task",
    endpoint: "http://127.0.0.1:9999/v1",
    secret: "fixture-lease",
    model: "gpt-6.3-astra",
    meta: {
      id: "gpt-6.3-astra",
      contextLength: 272000,
      supportsVision: true,
      supportsAudio: true,
      supportsReasoning: true,
    },
    modelMetadataFor: (id: string) => ({
      id,
      supportsVision: true,
      supportsAudio: true,
      supportsReasoning: true,
    }),
    reasoningEffortsFor: () => ["low", "high", "ultra", "persistent"],
    parseFrontmatter: (content: string) => ({ data: {}, body: content }),
  } as unknown as GatewayLaunchContext

  expect(() => codexGatewayProfile.project(baseCtx)).toThrow(/retired approval_policy/i)
  const grammar = codexGatewayProfile.arguments(
    baseConfig as never,
    { runtimeId: "codex-app-server" } as never
  )
  expect(() => grammar.assignment?.validate('approval_policy="untrusted"')).toThrow(
    /retired approval_policy/i
  )
  expect(() => grammar.assignment?.validate('approval_policy="on-request"')).not.toThrow()

  const okProjection = codexGatewayProfile.project({
    ...baseCtx,
    config: { ...baseConfig, process: { command: "codex", args: ["app-server"], env: {} } },
    modelPlan: {
      version: 3,
      primaryModelId: "gpt-6.3-astra",
      slots: {},
      models: ["gpt-6.3-astra"],
      fingerprint: "fp-1",
    },
  } as unknown as GatewayLaunchContext)
  expect(okProjection.codexModelCatalog?.models[0].inputModalities).toEqual([
    "text",
    "image",
    "audio",
  ])
  expect(codexGatewayProfile.slots?.(baseConfig as never)[0].reasoningEfforts).toEqual(
    expect.arrayContaining(["max", "ultra", "persistent"])
  )
})
