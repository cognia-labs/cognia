import { createMockAnthropicServer } from "../mocks/anthropic/server"
import { readAnthropicRequests, resetAnthropic, setAnthropicScenario } from "./anthropic-control"

beforeEach(() => {
  jest.replaceProperty(process, "env", {
    ...process.env,
    E2E_ANTHROPIC_CONTROL_TOKEN: "test-control-token",
  })
  delete process.env.E2E_TAURI_ANTHROPIC_BASE_URL
})

afterEach(() => jest.restoreAllMocks())

it("controls a token-protected loopback mock and reads only its redacted request facts", async () => {
  const server = createMockAnthropicServer()
  await server.start(0)
  try {
    process.env.E2E_ANTHROPIC_BASE_URL = server.baseUrl
    await setAnthropicScenario({ kind: "echo" })
    const marker = "cognia-e2e:desktop:abcd:turn-1"
    const response = await fetch(`${server.baseUrl}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        stream: true,
        model: "test",
        messages: [{ role: "user", content: `private prompt ${marker}` }],
      }),
    })
    expect(response.ok).toBe(true)
    await response.text()
    expect(await readAnthropicRequests()).toEqual({
      count: 1,
      hits: [{ model: "test", stream: true, messageCount: 1, markers: [marker] }],
    })
    await resetAnthropic()
    expect(await readAnthropicRequests()).toEqual({ count: 0, hits: [] })
  } finally {
    await server.stop()
  }
})

it("reports an interrupted desktop stream by marker without disclosing the prompt", async () => {
  const server = createMockAnthropicServer()
  await server.start(0)
  const controller = new AbortController()
  try {
    process.env.E2E_ANTHROPIC_BASE_URL = server.baseUrl
    const marker = "cognia-e2e:desktop:fab1:turn-1"
    await setAnthropicScenario({ kind: "stream-text", chunks: ["start", "end"], delayMs: 5000 })
    const response = await fetch(`${server.baseUrl}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "test",
        stream: true,
        messages: [{ role: "user", content: `local prompt ${marker}` }],
      }),
      signal: controller.signal,
    })
    expect(response.ok).toBe(true)
    const reader = response.body!.getReader()
    expect((await reader.read()).done).toBe(false)
    controller.abort()
    const [request] = await server.waitForMessages(1)
    const deadline = Date.now() + 2000
    while (!server.requestInterrupted(request) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(server.requestInterrupted(request)).toBe(true)
    expect(await readAnthropicRequests()).toEqual({
      count: 1,
      hits: [
        { model: "test", stream: true, messageCount: 1, markers: [marker], interrupted: true },
      ],
    })
    await resetAnthropic()
    expect(await readAnthropicRequests()).toEqual({ count: 0, hits: [] })
  } finally {
    controller.abort()
    await server.stop()
  }
})

it("never forwards a control token outside loopback", async () => {
  process.env.E2E_ANTHROPIC_BASE_URL = "https://example.invalid"
  const request = jest.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({}))
  await expect(resetAnthropic()).rejects.toThrow("loopback")
  expect(request).not.toHaveBeenCalled()
})

it("controls the isolated desktop endpoint for all three operations in a mixed run", async () => {
  process.env.E2E_ANTHROPIC_BASE_URL = "http://127.0.0.1:7410"
  process.env.E2E_TAURI_ANTHROPIC_BASE_URL = "http://127.0.0.1:7411"
  const request = jest.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({}))
  await setAnthropicScenario({ kind: "auth-error" })
  await readAnthropicRequests()
  await resetAnthropic()
  expect(request.mock.calls.map(([url]) => url)).toEqual(
    ["messages-scenario", "requests", "reset"].map(
      (path) => `http://127.0.0.1:7411/__control/${path}`
    )
  )
})

it("retains custom unauthenticated mock paths and bounds requests and redirects", async () => {
  delete process.env.E2E_ANTHROPIC_CONTROL_TOKEN
  process.env.E2E_ANTHROPIC_BASE_URL = "https://example.invalid/testing/"
  const request = jest.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({}))
  await resetAnthropic()
  expect(request).toHaveBeenCalledWith(
    "https://example.invalid/testing/__control/reset",
    expect.objectContaining({
      method: "POST",
      redirect: "error",
      signal: expect.any(AbortSignal),
    })
  )
  expect(new Headers(request.mock.calls[0][1]?.headers).has("x-cognia-control-token")).toBe(false)
})
