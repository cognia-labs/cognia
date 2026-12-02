import { invoke } from "@tauri-apps/api/core"
import {
  clearQQTokenCache,
  clearQQTokenCacheByToken,
  getQQAccessToken,
  getQQGatewayUrl,
  QQ_API_BASE,
  qqAuthHeaders,
} from "./auth"

const mockInvoke = invoke as jest.Mock

function httpResp(status: number, body: unknown) {
  return { status, headers: {}, body: typeof body === "string" ? body : JSON.stringify(body) }
}

beforeEach(() => {
  mockInvoke.mockReset()
  clearQQTokenCache("app1", "sec1")
})

describe("getQQAccessToken", () => {
  it("fetches and returns the access token", async () => {
    mockInvoke.mockResolvedValue(httpResp(200, { access_token: "tok-1", expires_in: "7200" }))
    await expect(getQQAccessToken("app1", "sec1")).resolves.toBe("tok-1")
    expect(mockInvoke).toHaveBeenCalledWith("connectors_http_request", {
      req: expect.objectContaining({ url: "https://api.bot.qq.com/app/getAppAccessToken" }),
    })
  })

  it("caches the token within its lifetime (single HTTP call)", async () => {
    mockInvoke.mockResolvedValue(httpResp(200, { access_token: "tok-1", expires_in: 7200 }))
    await getQQAccessToken("app1", "sec1")
    await getQQAccessToken("app1", "sec1")
    expect(mockInvoke).toHaveBeenCalledTimes(1)
  })

  it("throws when the platform returns no token", async () => {
    mockInvoke.mockResolvedValue(httpResp(200, { message: "bad secret" }))
    await expect(getQQAccessToken("app1", "sec1")).rejects.toThrow("bad secret")
  })

  it("fences stale concurrent token fetches so an invalidated request cannot overwrite a newer token (QQ-A12)", async () => {
    let resolveStale!: (v: unknown) => void
    mockInvoke
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveStale = resolve
          })
      )
      .mockResolvedValueOnce(httpResp(200, { access_token: "tok-fresh", expires_in: 7200 }))

    const staleReq = getQQAccessToken("app1", "sec1")
    clearQQTokenCache("app1", "sec1")
    await expect(getQQAccessToken("app1", "sec1")).resolves.toBe("tok-fresh")

    resolveStale(httpResp(200, { access_token: "tok-stale", expires_in: 7200 }))
    await expect(staleReq).resolves.toBe("tok-stale")

    // The cached token must remain the newer one, never rolled back to tok-stale.
    await expect(getQQAccessToken("app1", "sec1")).resolves.toBe("tok-fresh")
    expect(mockInvoke).toHaveBeenCalledTimes(2)
  })
})

describe("clearQQTokenCacheByToken", () => {
  it("evicts the entry that minted the token so the next resolve re-mints", async () => {
    mockInvoke.mockResolvedValue(httpResp(200, { access_token: "tok-1", expires_in: 7200 }))
    await getQQAccessToken("app1", "sec1")
    clearQQTokenCacheByToken("tok-1")
    mockInvoke.mockResolvedValue(httpResp(200, { access_token: "tok-2", expires_in: 7200 }))
    await expect(getQQAccessToken("app1", "sec1")).resolves.toBe("tok-2")
    expect(mockInvoke).toHaveBeenCalledTimes(2)
  })

  it("leaves unrelated cache entries alone", async () => {
    mockInvoke.mockResolvedValue(httpResp(200, { access_token: "tok-1", expires_in: 7200 }))
    await getQQAccessToken("app1", "sec1")
    clearQQTokenCacheByToken("some-other-token")
    await getQQAccessToken("app1", "sec1")
    expect(mockInvoke).toHaveBeenCalledTimes(1)
  })
})

describe("getQQGatewayUrl", () => {
  it("returns the websocket url", async () => {
    mockInvoke.mockResolvedValue(httpResp(200, { url: "wss://api.sgroup.qq.com/websocket" }))
    await expect(getQQGatewayUrl("tok")).resolves.toBe("wss://api.sgroup.qq.com/websocket")
  })

  it("throws when no url is returned", async () => {
    mockInvoke.mockResolvedValue(httpResp(500, { message: "down" }))
    await expect(getQQGatewayUrl("tok")).rejects.toThrow("down")
  })
})

describe("qqAuthHeaders", () => {
  it("uses the unified official API base", () => {
    expect(QQ_API_BASE).toBe("https://api.bot.qq.com")
  })
  it("uses the QQBot scheme", () => {
    expect(qqAuthHeaders("abc")).toEqual({
      Authorization: "QQBot abc",
      "Content-Type": "application/json",
    })
  })
})
