import { getBuiltInProviderCatalog } from "@cognia/provider-types/built-in-provider-catalog"

import { generateEmbedding } from "@cognia/vector/embedding"
import { createLlmClient } from "@/lib/twin/distill/llm"

import { embeddingRequestUrl, llmRequestUrl } from "./llm-request-url"

const realEnv = process.env
beforeEach(() => {
  process.env = Object.fromEntries(
    Object.entries(realEnv).filter(([name]) => !name.endsWith("_BASE_URL"))
  ) as NodeJS.ProcessEnv
})
afterEach(() => {
  process.env = realEnv
})

/** The address the client of `config` calls, or undefined when it cannot be built. */
async function requested(config: { provider: string; model: string; baseURL?: string }) {
  let url: string | undefined
  const client = createLlmClient({
    ...config,
    apiKey: "k",
    fetch: async (input) => {
      url = input instanceof Request ? input.url : String(input)
      return new Response("{}", { status: 400 })
    },
  })
  await client.complete("hi", { maxRetries: 0 }).catch(() => undefined)
  return url
}

const originOf = (url: string | undefined) => (url ? new URL(url).origin : undefined)

describe("llmRequestUrl", () => {
  const ids = getBuiltInProviderCatalog().map(({ id }) => id)

  it.each(ids)("names the address the client of %s calls by itself", async (provider) => {
    const config = { provider, model: "some-model" }
    const own = await requested(config)
    const baseURL = llmRequestUrl(config)
    expect(await requested({ ...config, baseURL })).toBe(own)
    if (own) expect(originOf(baseURL)).toBe(originOf(own))
  })

  it("covers providers that are really called, not only ones that cannot be built", async () => {
    for (const provider of ["openai", "anthropic", "google", "mistral", "cohere", "deepseek"]) {
      expect(await requested({ provider, model: "m" })).toBeDefined()
    }
  })

  it("follows the wire CommandCode picks by model", async () => {
    for (const model of ["claude-sonnet-5-6", "gpt-6"]) {
      const config = { provider: "commandcode", model }
      expect(originOf(llmRequestUrl(config))).toBe(originOf(await requested(config)))
    }
  })

  it("keeps the environment from moving a request, once the client is given the answer", async () => {
    process.env.ANTHROPIC_BASE_URL = "https://gateway.example/v1"
    const config = { provider: "anthropic", model: "m" }
    expect(originOf(await requested(config))).toBe("https://gateway.example")
    expect(originOf(await requested({ ...config, baseURL: llmRequestUrl(config) }))).toBe(
      "https://api.anthropic.com"
    )
  })

  it("prefers the address of the step", () => {
    expect(llmRequestUrl({ provider: "openai", model: "m", baseURL: "https://a.example/v1" })).toBe(
      "https://a.example/v1"
    )
  })

  it("has none for a provider that needs an address, or that it does not know", () => {
    expect(llmRequestUrl({ provider: "azure", model: "m" })).toBeUndefined()
    expect(llmRequestUrl({ provider: "someone-else", model: "m" })).toBeUndefined()
  })
})

describe("embeddingRequestUrl", () => {
  const realFetch = global.fetch
  afterEach(() => {
    global.fetch = realFetch
  })

  it.each(["openai", "google", "cohere", "mistral", "voyage"] as const)(
    "names the site an embedding of %s is requested from",
    async (provider) => {
      const urls: string[] = []
      global.fetch = (async (input: RequestInfo | URL) => {
        urls.push(input instanceof Request ? input.url : String(input))
        return new Response("{}", { status: 400 })
      }) as typeof fetch
      const baseURL = embeddingRequestUrl(provider)
      for (const config of [{}, { baseURL }]) {
        urls.length = 0
        await generateEmbedding("hi", { provider, model: "m", ...config }, "k").catch(
          () => undefined
        )
        expect(urls[0]).toBeDefined()
        expect(originOf(urls[0])).toBe(originOf(baseURL))
      }
    }
  )

  it("has none for a provider whose address depends on its settings", () => {
    expect(embeddingRequestUrl("amazon-bedrock")).toBeUndefined()
  })
})
