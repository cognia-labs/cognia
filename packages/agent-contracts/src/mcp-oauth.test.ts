import {
  MCP_UNAUTHORIZED_MARKER,
  checkedMcpGrant,
  isMarkedMcpUnauthorized,
  markMcpUnauthorized,
  matchesMcpGrant,
  mcpConsentUrl,
  mcpOAuthScopes,
  withMcpRegistrationScope,
} from "./mcp-oauth"

describe("MCP OAuth scope policy", () => {
  it("keeps scope sets stable across persisted representations", () => {
    expect(mcpOAuthScopes({ scopes: [" b a ", "a", null], scope: "unrelated" })).toEqual(["a", "b"])
    expect(mcpOAuthScopes({ scope: "b a b" })).toEqual(["a", "b"])
    expect(mcpOAuthScopes()).toEqual([])
  })

  it("leaves unscoped discovery alone and replaces duplicate scope parameters", () => {
    const url = new URL("https://example.org/?scope=a&scope=b&state=test")
    expect(mcpConsentUrl(url)).toBe(url)
    expect(mcpConsentUrl(url, "c").searchParams.getAll("scope")).toEqual(["c"])
  })

  it("records implicit fresh grants but does not reuse unknown or broader grants", () => {
    const issued = { scope: undefined }
    expect(checkedMcpGrant(issued, "a b")).toEqual({ scope: "a b" })
    expect(checkedMcpGrant(issued)).toBe(issued)
    expect(matchesMcpGrant(undefined, "a b")).toBe(false)
    expect(matchesMcpGrant("a", "a b")).toBe(true)
    expect(matchesMcpGrant("a:write", "a")).toBe(false)
    expect(matchesMcpGrant("a b")).toBe(true)
    expect(() => checkedMcpGrant({ scope: "b c" }, "a b")).toThrow(/scope/i)
  })

  it("forwards unrelated registrations and token requests unchanged", async () => {
    const guarded = jest.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) => new Response()
    )
    expect(withMcpRegistrationScope(guarded, undefined)).toBe(guarded)
    const send = withMcpRegistrationScope(guarded, {
      clientMetadata: { scope: "read" },
      redirectUrl: "https://local.example/cb",
    })
    for (const body of [
      'bad "redirect_uris"',
      JSON.stringify("redirect_uris"),
      JSON.stringify({
        redirect_uris: ["https://other.example"],
        grant_types: ["authorization_code"],
        response_types: ["code"],
        scope: "other",
      }),
      new URLSearchParams("grant_type=authorization_code"),
    ]) {
      const init = { method: "POST", body }
      await send("https://issuer.example", init)
      expect(guarded.mock.lastCall?.[1]).toBe(init)
    }
  })
})

describe("MCP unauthorized marker", () => {
  it("marks a refused credential once, at the start of the message", () => {
    const marked = markMcpUnauthorized("Streamable HTTP error: Error POSTing to endpoint: denied")
    expect(marked.startsWith(MCP_UNAUTHORIZED_MARKER)).toBe(true)
    expect(markMcpUnauthorized(marked)).toBe(marked)
    expect(isMarkedMcpUnauthorized(marked)).toBe(true)
  })

  it("does not read server text that merely mentions authorization as a marker", () => {
    expect(isMarkedMcpUnauthorized("MCP error -32603: Unauthorized: repo scope missing")).toBe(
      false
    )
    expect(isMarkedMcpUnauthorized(`tool said ${MCP_UNAUTHORIZED_MARKER}`)).toBe(false)
  })
})
