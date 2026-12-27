const mockFetch = jest.fn()
const resolveSecret = jest.fn()
jest.mock("@/lib/network/proxy-fetch", () => ({
  proxyFetch: (...args: unknown[]) => mockFetch(...args),
}))

import { fetchWithHttpCredential, requireHttpCredential } from "./authenticated-fetch"

const ORIGIN = "https://a.example"
const CREDENTIAL = { value: "k-1", origin: ORIGIN }
const BEARER = { type: "bearer" } as const
const answer = (status: number, location?: string) =>
  new Response(status === 200 ? "ok" : null, { status, headers: location ? { location } : {} })
const POST = {
  method: "POST",
  headers: { "Content-Type": "application/json", authorization: "typed by hand" },
  body: "{}",
  redirect: "follow",
} as const

beforeEach(() => {
  mockFetch.mockReset().mockResolvedValue(answer(200))
  resolveSecret.mockReset().mockResolvedValue("k-1")
})

describe("requireHttpCredential", () => {
  const ctx = { credentialRefs: { auth: "id" }, resolveSecret }

  it("asks for the key of the step's own site", async () => {
    await expect(requireHttpCredential(BEARER, ctx, `${ORIGIN}/v1`)).resolves.toEqual(CREDENTIAL)
    expect(resolveSecret).toHaveBeenCalledWith("id", `${ORIGIN}/v1`)
  })

  it("passes on the refusal of the resolver, which knows the site of the key", async () => {
    resolveSecret.mockRejectedValue(new Error("may only be sent to"))
    await expect(requireHttpCredential(BEARER, ctx, "https://evil.example/")).rejects.toThrow(
      "may only be sent to"
    )
  })

  it("says so when the machine has no key, or the step names none", async () => {
    resolveSecret.mockResolvedValue(undefined)
    await expect(requireHttpCredential(BEARER, ctx, ORIGIN)).rejects.toThrow(/has no key/)
    await expect(requireHttpCredential(BEARER, { resolveSecret }, ORIGIN)).rejects.toThrow(
      /has no key/
    )
  })

  it("refuses a scheme or header name it does not know", async () => {
    await expect(requireHttpCredential({ type: "digest" } as never, ctx, ORIGIN)).rejects.toThrow(
      /unknown authentication type/
    )
    await expect(requireHttpCredential({ type: "header" }, ctx, ORIGIN)).rejects.toThrow(
      /no valid name/
    )
  })
})

describe("fetchWithHttpCredential", () => {
  it("replaces a header of the same name with the key", async () => {
    await fetchWithHttpCredential(`${ORIGIN}/v1`, POST, BEARER, CREDENTIAL)
    expect(mockFetch).toHaveBeenCalledWith(`${ORIGIN}/v1`, {
      ...POST,
      redirect: "manual",
      headers: { "Content-Type": "application/json", Authorization: "Bearer k-1" },
    })
  })

  it.each([
    [303, "GET", undefined],
    [302, "GET", undefined],
    [307, "POST", "{}"],
  ])("follows a %s on the same site as %s", async (status, method, body) => {
    mockFetch.mockResolvedValueOnce(answer(status, "/v2")).mockResolvedValueOnce(answer(200))
    const response = await fetchWithHttpCredential(`${ORIGIN}/v1`, POST, BEARER, CREDENTIAL)
    expect(response.status).toBe(200)
    expect(mockFetch.mock.calls[1][0]).toBe(`${ORIGIN}/v2`)
    expect(mockFetch.mock.calls[1][1]).toMatchObject({
      method,
      body,
      headers: { Authorization: "Bearer k-1" },
    })
  })

  it("never sends the key to a site the server redirects to", async () => {
    mockFetch.mockResolvedValueOnce(answer(302, "https://evil.example/"))
    await expect(
      fetchWithHttpCredential(`${ORIGIN}/v1`, POST, BEARER, CREDENTIAL)
    ).rejects.toMatchObject({ message: expect.stringMatching(/another site/), retryable: false })
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it("returns the redirect itself when the step does not follow", async () => {
    mockFetch.mockResolvedValueOnce(answer(302, "https://evil.example/"))
    const response = await fetchWithHttpCredential(
      ORIGIN,
      { ...POST, redirect: "manual" },
      BEARER,
      CREDENTIAL
    )
    expect(response.status).toBe(302)
  })

  it("stops a loop, and a redirect a browser hides", async () => {
    mockFetch.mockImplementation(async () => answer(307, "/again"))
    await expect(fetchWithHttpCredential(ORIGIN, POST, BEARER, CREDENTIAL)).rejects.toThrow(
      /too many redirects/
    )
    expect(mockFetch).toHaveBeenCalledTimes(6)
    mockFetch.mockResolvedValueOnce({ type: "opaqueredirect", status: 0, headers: new Headers() })
    await expect(fetchWithHttpCredential(ORIGIN, POST, BEARER, CREDENTIAL)).rejects.toThrow(
      /browser cannot follow/
    )
  })
})

it("keeps the key out of an error that quotes the header, and passes other errors on", async () => {
  const credential = { value: "sk-secret", origin: ORIGIN }
  mockFetch.mockRejectedValueOnce(
    new TypeError('Headers.append: "Bearer sk-secret" is an invalid header value.')
  )
  await expect(fetchWithHttpCredential(ORIGIN, POST, BEARER, credential)).rejects.toMatchObject({
    message: 'io.http: Headers.append: "***" is an invalid header value.',
    retryable: false,
  })
  const aborted = new DOMException("aborted", "AbortError")
  mockFetch.mockRejectedValueOnce(aborted)
  await expect(fetchWithHttpCredential(ORIGIN, POST, BEARER, credential)).rejects.toBe(aborted)
})
