import {
  isHeaderText,
  openRouterBody,
  openRouterHeaders,
  withOpenRouterBody,
} from "./openrouter-request"

const HOME = "https://openrouter.ai/api/v1"
const site = { siteUrl: " https://app.example ", siteName: "My App" }

describe("openRouterHeaders", () => {
  it("names the app for OpenRouter alone", () => {
    expect(openRouterHeaders(site, HOME)).toEqual({
      "HTTP-Referer": "https://app.example",
      "X-Title": "My App",
    })
    for (const address of [
      "https://relay.example/v1",
      "http://openrouter.ai/api/v1",
      "",
      undefined,
    ])
      expect(openRouterHeaders(site, address)).toEqual({})
  })

  it("leaves out what is empty and what a header cannot carry", () => {
    expect(openRouterHeaders(undefined, HOME)).toEqual({})
    expect(openRouterHeaders({ siteUrl: "  ", siteName: "My App" }, HOME)).toEqual({
      "X-Title": "My App",
    })
    for (const siteName of ["我的应用", "a\r\nb", "Café"]) {
      expect(isHeaderText(siteName)).toBe(false)
      expect(openRouterHeaders({ siteName }, HOME)).toEqual({})
    }
  })
})

describe("openRouterBody", () => {
  const ordering = (enabled: boolean, allowFallbacks: boolean, order: string[]) =>
    openRouterBody({ providerOrdering: { enabled, allowFallbacks, order } })

  it("says which providers may answer, once the user chooses", () => {
    expect(ordering(true, true, ["azure", "groq"])).toEqual({
      provider: { order: ["azure", "groq"], allow_fallbacks: true },
    })
    expect(ordering(true, false, [])).toEqual({ provider: { allow_fallbacks: false } })
  })

  it("says nothing when there is nothing to say", () => {
    expect(openRouterBody(undefined)).toBeUndefined()
    expect(ordering(false, false, ["azure"])).toBeUndefined()
    expect(ordering(true, true, [])).toBeUndefined()
  })
})

describe("withOpenRouterBody", () => {
  const fields = { provider: { order: ["azure"], allow_fallbacks: false } }
  const init = { method: "POST", body: JSON.stringify({ model: "m", stream: true }) }

  it("adds the fields to a request for OpenRouter", async () => {
    const send = jest.fn()
    await withOpenRouterBody(fields, send)(`${HOME}/chat/completions`, init)
    const [url, sent] = send.mock.calls[0]
    expect(url).toBe(`${HOME}/chat/completions`)
    expect(sent.method).toBe("POST")
    expect(JSON.parse(sent.body)).toEqual({ model: "m", stream: true, ...fields })
  })

  it("leaves every other request as it is", async () => {
    const send = jest.fn()
    const fetchWithBody = withOpenRouterBody(fields, send)
    await fetchWithBody("https://relay.example/v1/chat/completions", init)
    await fetchWithBody(new URL(`${HOME}/models`), { method: "GET" })
    expect(send.mock.calls.map(([, sent]) => sent)).toEqual([init, { method: "GET" }])
    expect(withOpenRouterBody(undefined, send)).toBe(send)
  })
})
