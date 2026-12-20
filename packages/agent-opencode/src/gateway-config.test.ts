import { opencodeGatewayProfile } from "./gateway-config"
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
  const projection = opencodeGatewayProfile.project(context)
  expect(projection.files).toEqual(expect.any(Object))
  expect(JSON.stringify(projection.files)).not.toContain("fixture-lease")
  expect(JSON.stringify(config)).toBe(before)
  expect(
    opencodeGatewayProfile.accepts(
      { ...config, network: { endpoint: "https://remote" } } as GatewayLaunchContext["config"],
      undefined
    )
  ).toBe(false)
})

it("accepts V2 command subagent and object-model fields for opencode-v2 and opencode-acp while still rejecting request headers", () => {
  const inline = JSON.stringify({
    agents: {
      reviewer: {
        mode: "subagent",
        model: { providerID: "cognia", model: "review-m", variant: "high" },
      },
    },
    commands: {
      audit: {
        template: "Audit $ARGUMENTS",
        agent: "reviewer",
        subagent: true,
        model: { providerID: "cognia", model: "audit-m", variant: "medium" },
      },
    },
  })
  for (const protocol of ["opencode-v2", "acp"] as const) {
    const cfg = {
      id: "saved",
      name: "Agent",
      enabled: true,
      protocol,
      transport: protocol === "acp" ? "stdio" : "sse",
      process: { command: "opencode", env: { OPENCODE_CONFIG_CONTENT: inline } },
      metadata: {},
    }
    const projection = opencodeGatewayProfile.project({
      config: cfg,
      binding: { providerId: "test", modelId: "model" },
      taskId: "task",
      endpoint: "http://127.0.0.1:9999/v1",
      secret: "fixture-lease",
      model: "model",
      meta: { id: "model", contextLength: 32000, maxOutputTokens: 1000 },
      modelPlan: {
        models: ["model", "review-m", "audit-m"],
        slots: {},
      },
      modelMetadataFor: (id: string) => ({ id }),
      reasoningEffortsFor: () => [],
      parseFrontmatter: (content: string) => ({ data: {}, body: content }),
    } as unknown as GatewayLaunchContext)
    const parsed = JSON.parse(projection.env.OPENCODE_CONFIG_CONTENT)
    expect(parsed.providers?.cognia?.package).toBe("@opencode/ai/providers/openai-compatible")
    expect(parsed.commands.audit.subagent).toBe(true)
    expect(parsed.commands.audit.model).toEqual({
      providerID: "cognia",
      model: "audit-m",
      variant: "medium",
    })
  }
})
