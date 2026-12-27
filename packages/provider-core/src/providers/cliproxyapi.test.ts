import {
  CLIProxyAPIError,
  buildModelId,
  fetchModels,
  getServerAddress,
  getWebUIURL,
  maskCLIProxyApiKey,
  parseCLIProxyModelId,
  testConnection,
  withServerAddress,
} from "./cliproxyapi"

const fetchMock = jest.fn()

function response(body: unknown, init: { status?: number; statusText?: string } = {}) {
  const status = init.status ?? 200
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: init.statusText ?? "",
    json: async () => body,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  } as Response
}

describe("CLIProxyAPI helpers", () => {
  beforeEach(() => {
    fetchMock.mockReset()
    ;(globalThis as unknown as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch
  })

  it("reads the address out of the base URL requests go to", () => {
    expect(getServerAddress()).toEqual({ host: "localhost", port: 8317 })
    expect(getServerAddress("http://127.0.0.1:9000/v1")).toEqual({ host: "127.0.0.1", port: 9000 })
    expect(getServerAddress("https://proxy.example/v1")).toEqual({
      host: "proxy.example",
      port: 443,
    })
    expect(getServerAddress("not a url")).toBeNull()
  })

  it("changes only the host or the port of a base URL", () => {
    expect(withServerAddress(undefined, { port: 9000 })).toBe("http://localhost:9000/v1")
    expect(withServerAddress("https://proxy.example/api/v1", { host: "other.example" })).toBe(
      "https://other.example/api/v1"
    )
    expect(withServerAddress("http://localhost:8317", { host: "10.0.0.2" })).toBe(
      "http://10.0.0.2:8317/v1"
    )
  })

  it("opens the management page of the same server", () => {
    expect(getWebUIURL()).toBe("http://localhost:8317/management.html")
    expect(getWebUIURL("https://proxy.example/v1")).toBe("https://proxy.example/management.html")
    expect(getWebUIURL("not a url")).toBeNull()
  })

  it("asks the base URL itself, whatever its scheme and path", async () => {
    fetchMock.mockResolvedValue(response({ data: [] }))
    await testConnection("key", "https://proxy.example/api/v1/")
    await fetchModels("key")
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "https://proxy.example/api/v1/models",
      "http://localhost:8317/v1/models",
    ])
  })

  it("tests connection and reports HTTP failures without throwing", async () => {
    fetchMock.mockResolvedValueOnce(response({ data: [] }))
    await expect(testConnection("key")).resolves.toMatchObject({ success: true })

    fetchMock.mockResolvedValueOnce(
      response("bad key", { status: 401, statusText: "Unauthorized" })
    )
    await expect(testConnection("bad")).resolves.toMatchObject({
      success: false,
      message: expect.stringContaining("401"),
    })
  })

  it("maps OpenAI-compatible model lists and preserves typed API errors", async () => {
    fetchMock.mockResolvedValueOnce(
      response({ data: [{ id: "openai/gpt-4o", owned_by: "openai" }] })
    )
    await expect(fetchModels("key")).resolves.toEqual([
      { id: "openai/gpt-4o", name: "openai/gpt-4o", provider: "openai" },
    ])

    fetchMock.mockResolvedValueOnce(response({}, { status: 500, statusText: "Server Error" }))
    await expect(fetchModels("key")).rejects.toBeInstanceOf(CLIProxyAPIError)
  })

  it("handles display helpers", () => {
    expect(maskCLIProxyApiKey("abcd1234wxyz")).toBe("abcd...wxyz")
    expect(parseCLIProxyModelId("openai/gpt-4o")).toEqual({ prefix: "openai", model: "gpt-4o" })
    expect(buildModelId("gpt-4o", "openai")).toBe("openai/gpt-4o")
  })
})
