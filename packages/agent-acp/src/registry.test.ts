import { fetchAcpRegistry, resetAcpRegistryCacheForTests, validateAcpRegistry } from "./registry"

const catalog = {
  version: "1.0.0",
  agents: [
    {
      id: "codex-acp",
      name: "Codex",
      version: "1.1.9",
      description: "Codex adapter",
      distribution: {
        npx: { package: "@agentclientprotocol/codex-acp@1.1.9", args: ["--stdio"] },
      },
    },
  ],
}

describe("ACP Registry v1", () => {
  beforeEach(() => resetAcpRegistryCacheForTests())

  it("validates the catalog and rejects malformed executable fields", () => {
    expect(validateAcpRegistry(catalog)).toEqual(catalog)
    expect(() =>
      validateAcpRegistry({
        version: "1.0.0",
        agents: [{ ...catalog.agents[0], id: "../escape" }],
      })
    ).toThrow("id")
  })

  it("uses ETag revalidation and a 15-minute in-process cache", async () => {
    let now = 1_000
    const fetcher = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.headers).toEqual(expect.objectContaining({ Accept: "application/json" }))
      return new Response(JSON.stringify(catalog), {
        status: 200,
        headers: { ETag: '"catalog-1"' },
      })
    })

    await expect(fetchAcpRegistry({ fetcher, now: () => now })).resolves.toEqual(catalog)
    now += 14 * 60_000
    await expect(fetchAcpRegistry({ fetcher, now: () => now })).resolves.toEqual(catalog)
    expect(fetcher).toHaveBeenCalledTimes(1)

    now += 2 * 60_000
    fetcher.mockImplementationOnce(async (_input, init) => {
      expect(init?.headers).toEqual(expect.objectContaining({ "If-None-Match": '"catalog-1"' }))
      return new Response(null, { status: 304 })
    })
    await expect(fetchAcpRegistry({ fetcher, now: () => now })).resolves.toEqual(catalog)
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it("falls back offline", async () => {
    const fallback = { version: "1.0.0", agents: [] }
    await expect(
      fetchAcpRegistry({
        fetcher: async () => {
          throw new Error("offline")
        },
        fallback,
      })
    ).resolves.toEqual(fallback)
  })
})
