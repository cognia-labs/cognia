import { testAndDiscoverBedrock } from "./bedrock-connection"
jest.mock("@/lib/ai/ledgered-model-call", () => ({
  ...jest.requireActual("@/lib/ai/ledgered-model-call"),
}))
jest.mock("@/lib/router-fusion/gate/current-settings", () => ({
  currentRouterFusionGateSettings: async () => null,
}))

describe("testAndDiscoverBedrock", () => {
  it("uses the default-chain sidecar model and merges account-aware discovery", async () => {
    const generateText = jest.fn().mockResolvedValue({ text: "OK" })
    const discover = jest
      .fn()
      .mockResolvedValue([{ id: "us.amazon.nova-lite-v1:0", name: "US Nova Lite" }])

    const result = await testAndDiscoverBedrock(
      {
        providerId: "bedrock",
        enabled: true,
        defaultModel: "us.amazon.nova-lite-v1:0",
        bedrock: { authMode: "default-chain", region: "us-east-1", profile: "engineering" },
      },
      { generateText, discover }
    )

    expect(result.test.success).toBe(true)
    expect(result.models).toEqual([{ id: "us.amazon.nova-lite-v1:0", name: "US Nova Lite" }])
    expect(discover).toHaveBeenCalledWith(
      expect.objectContaining({ bedrockAuthMode: "default-chain", profile: "engineering" })
    )
  })

  it("tests API-key mode without calling the IAM control-plane discovery API", async () => {
    const generateText = jest.fn().mockResolvedValue({ text: "OK" })
    const discover = jest.fn()
    const result = await testAndDiscoverBedrock(
      {
        providerId: "bedrock",
        enabled: true,
        defaultModel: "amazon.nova-lite-v1:0",
        bedrock: {
          authMode: "api-key",
          region: "us-east-1",
          apiKey: "bedrock-secret",
        },
      },
      { generateText, discover }
    )
    expect(result.test.success).toBe(true)
    expect(discover).not.toHaveBeenCalled()
  })

  it("returns actionable validation failures without echoing IAM secrets", async () => {
    const result = await testAndDiscoverBedrock({
      providerId: "bedrock",
      enabled: true,
      defaultModel: "us.amazon.nova-lite-v1:0",
      bedrock: {
        authMode: "iam",
        region: "",
        accessKeyId: "AKIA-DO-NOT-ECHO",
        secretAccessKey: "secret-do-not-echo",
      },
    })
    expect(result.test.success).toBe(false)
    expect(result.test.message).toContain("region")
    expect(JSON.stringify(result)).not.toContain("AKIA-DO-NOT-ECHO")
    expect(JSON.stringify(result)).not.toContain("secret-do-not-echo")
  })
})

it("reserves a Bedrock model probe before sending and keeps IAM discovery out of the charge", async () => {
  const ledger = jest.requireMock<typeof import("@/lib/ai/ledgered-model-call")>(
    "@/lib/ai/ledgered-model-call"
  )
  const reserve = jest
    .spyOn(ledger, "withLedgeredGeneration")
    .mockRejectedValue(new Error("budget refused"))
  const generateText = jest.fn()
  try {
    const { test } = await testAndDiscoverBedrock(
      {
        providerId: "bedrock",
        enabled: true,
        defaultModel: "model-a",
        bedrock: { authMode: "api-key", apiKey: "fixture", region: "us-east-1" },
      },
      { generateText, discover: jest.fn() }
    )
    expect(reserve).toHaveBeenCalledWith(
      expect.objectContaining({
        binding: expect.objectContaining({ providerId: "bedrock", modelId: "model-a" }),
        maxOutputTokens: 4,
      }),
      expect.any(Function)
    )
    expect(test.success).toBe(false)
    expect(generateText).not.toHaveBeenCalled()
  } finally {
    reserve.mockRestore()
  }
})
