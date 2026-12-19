import { claudeGatewayProfile } from "./gateway-config"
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
  const projection = claudeGatewayProfile.project(context)
  expect(projection.files).toEqual(expect.any(Object))
  expect(JSON.stringify(projection.files)).not.toContain("fixture-lease")
  expect(JSON.stringify(config)).toBe(before)
  expect(
    claudeGatewayProfile.accepts(
      { ...config, network: { endpoint: "https://remote" } } as GatewayLaunchContext["config"],
      undefined
    )
  ).toBe(false)
  expect(projection.env.ANTHROPIC_DEFAULT_FABLE_MODEL).toBe("model")
  const withSlots = claudeGatewayProfile.project({
    ...context,
    modelPlan: {
      version: 3,
      primaryModelId: "model",
      models: ["model", "fable-custom", "sub-custom"],
      fingerprint: "fp",
      slots: {
        "tier.fable": { modelId: "fable-custom", source: "config" },
        "subagent.default": {
          modelId: "sub-custom",
          reasoningEffort: "high",
          source: "config",
        },
      },
    },
  })
  expect(withSlots.env.ANTHROPIC_DEFAULT_FABLE_MODEL).toBe("fable-custom")
  expect(withSlots.env.CLAUDE_CODE_SUBAGENT_MODEL).toBe("sub-custom")
  expect(withSlots.env.CLAUDE_CODE_EFFORT_LEVEL).toBe("high")
})
