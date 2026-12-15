import { buildProviderCoreRuntimeAdapters } from "./provider-core-runtime-deps"
import { isTauri } from "@/lib/tauri"
import { proxyFetch } from "@/lib/network/proxy-fetch"
import { loggers } from "@cognia/logging"

describe("buildProviderCoreRuntimeAdapters", () => {
  it("wires the host's Tauri detector", () => {
    expect(buildProviderCoreRuntimeAdapters().isTauri).toBe(isTauri)
  })

  it("wires the ai logger so provider-core stops swallowing into its noop logger", () => {
    expect(buildProviderCoreRuntimeAdapters().loggers?.ai).toBe(loggers.ai)
  })

  /**
   * The whole point of the bridge: provider-core's own default is a bare
   * `fetch`, which the packaged shell's CSP (`connect-src` carries no `http:`)
   * blocks before it leaves the WebView. `proxyFetch` routes through the Rust
   * `proxy_http_request` command, and reqwest is bound by neither CSP nor CORS.
   *
   * Identity — not merely "is a function" — is the assertion that matters.
   * `blockPrivateHosts` is the per-request SSRF guard the Rust side reads as
   * `blockPrivate`; a wrapper that injected it would make loopback unreachable
   * and kill every local inference server, i.e. exactly the traffic this
   * bridge exists to carry. An un-wrapped pass-through has nowhere to inject
   * it, so pinning identity pins that guarantee too.
   */
  it("routes provider-core network calls through the Rust-backed proxy fetch, un-wrapped", () => {
    expect(buildProviderCoreRuntimeAdapters().proxyFetch).toBe(proxyFetch)
  })
})

jest.mock("@/lib/ai/ledgered-model-call", () => ({
  ...jest.requireActual("@/lib/ai/ledgered-model-call"),
  beginLedgeredGeneration: jest.fn(),
}))
it.each([
  { prompt_tokens: 12, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 4 } },
  { input_tokens: 8, output_tokens: 1, cache_read_input_tokens: 4 },
])("settles one paid probe using real wire usage %p", async (usage) => {
  const { beginLedgeredGeneration } = await import("@/lib/ai/ledgered-model-call")
  const lease = {
    notSent: jest.fn(),
    runId: "test",
    options: { maxOutputTokens: 1, maxRetries: 0 as const },
    succeeded: jest.fn(),
    failed: jest.fn(),
    unknown: jest.fn(),
  }
  jest.mocked(beginLedgeredGeneration).mockResolvedValueOnce(lease)
  const probe = buildProviderCoreRuntimeAdapters().generationProbe!
  const result = await probe({ providerId: "actual", modelId: "m", prompt: "." }, async () =>
    Response.json({ usage })
  )
  expect(beginLedgeredGeneration).toHaveBeenCalledWith(
    expect.objectContaining({
      binding: expect.objectContaining({ providerId: "actual", modelId: "m" }),
      maxOutputTokens: 1,
    })
  )
  expect(lease.succeeded).toHaveBeenCalledWith({
    inputTokens: 12,
    outputTokens: 1,
    cacheReadTokens: 4,
  })
  expect(await result.json()).toEqual({ usage })
})
