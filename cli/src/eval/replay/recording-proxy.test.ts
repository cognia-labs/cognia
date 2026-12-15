import { createRecordingProxy } from "./recording-proxy"

describe("createRecordingProxy", () => {
  it("blocks a provider request containing PII before forwarding it", async () => {
    const fetchImpl = jest.fn()
    const proxy = createRecordingProxy({ fetchImpl: fetchImpl as typeof fetch })
    await proxy.start()

    try {
      const response = await fetch(`${proxy.baseUrl}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "claude-test",
          messages: [{ role: "user", content: "Email alice@example.com" }],
        }),
      })

      expect(response.status).toBe(502)
      await expect(response.text()).resolves.toContain("PII gate")
      expect(fetchImpl).not.toHaveBeenCalled()
    } finally {
      await proxy.stop()
    }
  })
})

const mockReserve = jest.fn()
const mockSettle = jest.fn()
const mockDb = {
  mode: "writer",
  ensureFusionSnapshot: async () => true,
  flush: jest.fn(async () => {}),
}
jest.mock("@/cli/src/db/bootstrap", () => ({
  cliStoreMayHoldRows: () => Boolean(mockReserve.getMockImplementation()),
  ensureCliDb: async () => mockDb,
}))
jest.mock("@/lib/router-fusion/gate/current-settings", () => ({
  currentRouterFusionGateSettings: async () => ({
    routerFusion: { enabled: true, surfaces: { gatewayPassthroughLedger: true } },
  }),
}))
jest.mock("@/lib/router-fusion/gate/load-engine", () => ({
  loadRouterFusionHost: async () => ({
    reservePassthroughCall: mockReserve,
    settlePassthroughCall: mockSettle,
  }),
}))

it("gates recording before dispatch and does not charge token counting", async () => {
  mockReserve.mockResolvedValue({ kind: "refused", code: "BUDGET_EXCEEDED" })
  const fetchImpl = jest.fn(async () => new Response('{"input_tokens":10}'))
  const proxy = createRecordingProxy({ fetchImpl })
  await proxy.start()
  try {
    const init = {
      method: "POST",
      body: JSON.stringify({
        model: "fixture",
        max_tokens: 31,
        messages: [{ role: "user", content: "test" }],
      }),
    }
    const denied = await fetch(proxy.baseUrl + "/v1/messages?beta=true", init)
    expect(denied.status).toBe(402)
    expect(fetchImpl).not.toHaveBeenCalled()
    const count = await fetch(proxy.baseUrl + "/v1/messages/count_tokens", init)
    expect(count.status).toBe(200)
    expect(mockReserve).toHaveBeenCalledTimes(1)
    expect(mockReserve).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: "anthropic", modelId: "fixture", maxOutputTokens: 31 }),
      expect.anything()
    )
    expect(proxy.snapshot().tapes).toHaveLength(0)
  } finally {
    await proxy.stop()
  }
})
it("settles split Anthropic stream usage and preserves the tape", async () => {
  mockReserve.mockResolvedValue({ kind: "reserved", runId: "run", attemptId: "attempt" })
  mockSettle.mockResolvedValue({ sealed: true })
  const text = [
    'data: {"type":"message_start","message":{"usage":{"input_tokens":11,"cache_read_input_tokens":7}}}',
    'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"answer"}}',
    'data: {"type":"message_delta","usage":{"output_tokens":5}}',
    'data: {"type":"message_stop"}',
  ].join("\n\n")
  const proxy = createRecordingProxy({
    provider: "relay",
    fetchImpl: async () => new Response(text, { headers: { "content-type": "text/event-stream" } }),
  })
  await proxy.start()
  try {
    const response = await fetch(proxy.baseUrl + "/v1/messages", {
      method: "POST",
      body: JSON.stringify({
        model: "fixture",
        max_tokens: 20,
        stream: true,
        messages: [{ role: "user", content: "hello" }],
      }),
    })
    expect(await response.text()).toBe(text)
    expect(response.headers.get("x-cognia-run-id")).toBe("run")
    expect(mockReserve).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: "relay" }),
      expect.anything()
    )
    expect(mockSettle).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: "succeeded",
        usage: expect.objectContaining({ inputTokens: 18, outputTokens: 5, cacheReadTokens: 7 }),
      })
    )
    expect(Object.values(proxy.snapshot().assets)).toEqual([["answer"]])
  } finally {
    await proxy.stop()
  }
})
