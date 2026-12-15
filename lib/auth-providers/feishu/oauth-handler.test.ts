/**
 * Lark OAuth handler tests — OAuth 2.0 send-as-user flow.
 *
 * Mocks Dexie row reads, keyring get/set, the durable pending store, and the
 * two HTTP calls (v2 token exchange + user_info) so the test can drive the
 * full happy-path and the common failure paths without touching real networks.
 */

jest.mock("@/lib/db/adapter-instances", () => ({
  getAdapterInstance: jest.fn(),
  updateAdapterInstance: jest.fn().mockResolvedValue(undefined),
}))
jest.mock("./host-auth", () => ({
  reconcileLarkConnection: jest.fn(),
  assertLarkIdentityAvailable: jest.fn(),
}))

const mockHttp = jest.fn()
const mockKeyringGet = jest.fn()
const mockKeyringSet = jest.fn().mockResolvedValue(undefined)
jest.mock("@/lib/connectors/tauri/commands", () => ({
  connectorsHttpRequest: (input: unknown) => mockHttp(input),
  connectorsKeyringGet: (adapterId: string, credential: string) =>
    mockKeyringGet(adapterId, credential),
  connectorsLarkUserAuth: jest.fn(async (input) =>
    input.action === "snapshot"
      ? { authorizationEpoch: "auth-a" }
      : { authorizationEpoch: "auth-b", accessToken: input.accessToken }
  ),
  connectorsKeyringSet: (adapterId: string, credential: string, value: string) =>
    mockKeyringSet(adapterId, credential, value),
}))

const mockGetPending = jest.fn()
const mockClearPending = jest.fn()
jest.mock("./oauth-pending", () => ({
  getLarkOAuthPending: (adapterId: string, state: string) => mockGetPending(adapterId, state),
  clearLarkOAuthPending: (adapterId: string, state: string) => mockClearPending(adapterId, state),
}))

import { createHash } from "node:crypto"
import { buildLarkOAuthState, parseLarkOAuthState, handleLarkOAuth } from "./oauth-handler"
import { connectorsLarkUserAuth } from "@/lib/connectors/tauri/commands"
import { getAdapterInstance, updateAdapterInstance } from "@/lib/db/adapter-instances"
import { assertLarkIdentityAvailable, reconcileLarkConnection } from "./host-auth"
import { ConnectionIdentityConflict } from "@/lib/plugin/auth/connection-manager"

const mockGetAdapter = getAdapterInstance as jest.Mock
const mockUpdateAdapter = updateAdapterInstance as jest.Mock

const REDIRECT = "https://relay.example/oauth/lark/callback"
const ALICE = createHash("sha256").update("ou_alice").digest("hex")
const BOB = createHash("sha256").update("ou_bob").digest("hex")

const makeAdapterRow = () => ({
  id: "lk-1",
  type: "lark",
  displayName: "My Lark",
  enabled: true,
  transportMode: "long-connection",
  settings: { appId: "cli_test123" },
  credentialsRef: { keyringService: "com.cognia.platforms", accounts: ["appSecret"] },
  trigger: { rules: [], blockers: [], storeUnmatchedInDraftMode: false },
  defaultMode: "auto",
  mediaModelPolicy: "local_extract_only",
  createdAt: 1,
  updatedAt: 1,
})

/**
 * Make `getLarkOAuthPending` return a pending record for exactly `state`: the
 * owner's settings sign-in, or a link issued to `principal`.
 */
function primePending(state: string, principal?: string) {
  mockGetPending.mockImplementation((_adapterId: string, asked: string) =>
    asked === state
      ? {
          state,
          codeVerifier: "verifier-1",
          redirectUri: REDIRECT,
          ts: Date.now(),
          ...(principal ? { principal, authorizationEpoch: "auth-a" } : { appEpoch: "1:1" }),
        }
      : undefined
  )
}

/** v2 token-exchange HTTP response (flat OAuth 2.0 shape). */
function tokenV2Response() {
  return {
    status: 200,
    headers: {},
    body: JSON.stringify({
      code: 0,
      access_token: "u-access-789",
      refresh_token: "u-refresh-abc",
      expires_in: 7200,
      refresh_token_expires_in: 31_104_000,
      token_type: "Bearer",
      scope: "offline_access im:message",
    }),
  }
}

/** user_info HTTP response. */
function userInfoResponse(overrides: Record<string, unknown> = {}) {
  return {
    status: 200,
    headers: {},
    body: JSON.stringify({
      code: 0,
      data: {
        open_id: "ou_alice",
        tenant_key: "tenant-alice",
        union_id: "on_alice",
        name: "Alice",
        avatar_url: "https://lark.example.com/alice.png",
        email: "alice@example.com",
        enterprise_email: "alice@bigcorp.example.com",
        ...overrides,
      },
    }),
  }
}

beforeEach(() => {
  mockHttp.mockReset()
  mockKeyringGet.mockReset()
  // appId + appSecret both resolve from the keyring by default.
  mockKeyringGet.mockImplementation(async (_id: string, cred: string) =>
    cred === "appId" ? "cli_test123" : cred === "appSecret" ? "secret_456" : null
  )
  mockKeyringSet.mockReset().mockResolvedValue(undefined)
  mockGetAdapter.mockReset()
  mockUpdateAdapter.mockReset().mockResolvedValue(undefined)
  mockGetPending.mockReset()
  mockClearPending.mockReset()
  jest.mocked(assertLarkIdentityAvailable).mockReset().mockResolvedValue(undefined)
  jest.mocked(reconcileLarkConnection).mockReset().mockResolvedValue(undefined)
})

describe("buildLarkOAuthState / parseLarkOAuthState", () => {
  it("round-trips adapterId + nonce", () => {
    const state = buildLarkOAuthState("lk-1", "abc123")
    expect(state).toBe("lark:lk-1:abc123")
    expect(parseLarkOAuthState(state)).toEqual({ adapterId: "lk-1", nonce: "abc123" })
  })

  it("handles nonces that contain ':' by joining the tail", () => {
    const state = buildLarkOAuthState("lk-1", "abc:def")
    expect(parseLarkOAuthState(state)).toEqual({ adapterId: "lk-1", nonce: "abc:def" })
  })

  it("returns null for non-lark state", () => {
    expect(parseLarkOAuthState("slack:adp:nonce")).toBeNull()
  })

  it("returns null for missing parts", () => {
    expect(parseLarkOAuthState("lark:")).toBeNull()
    expect(parseLarkOAuthState("garbage")).toBeNull()
  })
})

describe("handleLarkOAuth — happy path", () => {
  it("refuses a duplicate identity before publishing a second native authorization", async () => {
    const state = buildLarkOAuthState("lk-1", "duplicate")
    primePending(state)
    mockGetAdapter.mockResolvedValueOnce(makeAdapterRow())
    mockHttp.mockResolvedValueOnce(tokenV2Response()).mockResolvedValueOnce(userInfoResponse())
    const conflict = new ConnectionIdentityConflict()
    jest.mocked(assertLarkIdentityAvailable).mockRejectedValueOnce(conflict)
    await expect(handleLarkOAuth("code", { state })).rejects.toBe(conflict)
    expect(connectorsLarkUserAuth).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "authorize" })
    )
    expect(mockUpdateAdapter).not.toHaveBeenCalled()
  })

  it("rolls back only the just-published epoch if another provider wins the identity slot", async () => {
    const state = buildLarkOAuthState("lk-1", "racing-duplicate")
    primePending(state)
    mockGetAdapter.mockResolvedValueOnce(makeAdapterRow())
    mockHttp.mockResolvedValueOnce(tokenV2Response()).mockResolvedValueOnce(userInfoResponse())
    const conflict = new ConnectionIdentityConflict()
    jest.mocked(reconcileLarkConnection).mockRejectedValueOnce(conflict)
    mockGetAdapter.mockImplementationOnce(async () => ({
      ...makeAdapterRow(),
      ...mockUpdateAdapter.mock.calls[0][1],
    }))
    await expect(handleLarkOAuth("code", { state })).rejects.toBe(conflict)
    expect(mockUpdateAdapter).toHaveBeenCalledTimes(2)
    expect(mockUpdateAdapter.mock.calls[1][1]).toEqual({
      settings: { appId: "cli_test123", authorizedUsers: {} },
      credentialsRef: makeAdapterRow().credentialsRef,
    })
    expect(connectorsLarkUserAuth).toHaveBeenCalledWith({
      action: "disconnect",
      adapterId: "lk-1",
      principal: ALICE,
      expectedAuthorizationEpoch: "auth-b",
    })
  })

  it("exchanges code, resolves identity, persists tokens, stamps connectedUser", async () => {
    const state = buildLarkOAuthState("lk-1", "nonce-1")
    primePending(state)
    mockGetAdapter.mockResolvedValueOnce(makeAdapterRow())
    mockKeyringGet.mockResolvedValueOnce("secret_456")
    // 1st HTTP: v2 token exchange. 2nd HTTP: user_info.
    mockHttp.mockResolvedValueOnce(tokenV2Response()).mockResolvedValueOnce(userInfoResponse())

    const before = Date.now()
    const result = await handleLarkOAuth("oauth-code-1", { state })
    const after = Date.now()

    expect(result.openId).toBe("ou_alice")
    expect(result.authorizationEpoch).toBe("auth-b")
    expect(result.name).toBe("Alice")
    expect(result.email).toBe("alice@example.com")
    expect(result.expiresAtMs).toBeGreaterThanOrEqual(before + 7200 * 1000)
    expect(result.expiresAtMs).toBeLessThanOrEqual(after + 7200 * 1000)

    // Tokens persisted in keyring.
    expect(connectorsLarkUserAuth).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "authorize",
        adapterId: "lk-1",
        principal: ALICE,
        expectedAuthorizationEpoch: "auth-a",
        pendingState: state,
        accessToken: "u-access-789",
        refreshToken: "u-refresh-abc",
      })
    )
    expect(mockKeyringSet).not.toHaveBeenCalled()

    // Adapter row stamped with connectedUser and the credentials ref
    // gained the two new account names.
    expect(mockUpdateAdapter).toHaveBeenCalledTimes(1)
    expect(mockUpdateAdapter).toHaveBeenCalledWith(
      "lk-1",
      expect.objectContaining({
        settings: expect.objectContaining({
          connectedUser: expect.objectContaining({ authorizationEpoch: "auth-b" }),
        }),
      })
    )
    const patch = mockUpdateAdapter.mock.calls[0][1]
    expect(patch.settings.connectedUser.openId).toBe("ou_alice")
    expect(patch.settings.authorizedUsers[ALICE]).toEqual(patch.settings.connectedUser)
    expect(patch.settings.connectedUser.tenantKey).toBe("tenant-alice")
    // Granted scopes normalized (split, deduped, sorted) and stamped.
    expect(patch.settings.connectedScopes.scopes).toEqual(["im:message", "offline_access"])
    expect(patch.credentialsRef.accounts).toEqual(
      expect.arrayContaining(["appSecret", `user_token.${ALICE}`, `user_refresh_token.${ALICE}`])
    )

    // Native publication consumes the checked pending state; no delayed renderer delete.
    expect(mockClearPending).not.toHaveBeenCalled()
  })

  it("v2 token endpoint gets client creds + PKCE verifier + the pending redirect_uri", async () => {
    const state = buildLarkOAuthState("lk-1", "nonce")
    primePending(state)
    mockGetAdapter.mockResolvedValueOnce(makeAdapterRow())
    mockHttp.mockResolvedValueOnce(tokenV2Response()).mockResolvedValueOnce(userInfoResponse())

    await handleLarkOAuth("the-code", { state })

    const tokenCall = mockHttp.mock.calls[0][0]
    expect(tokenCall.url).toBe("https://open.feishu.cn/open-apis/authen/v2/oauth/token")
    expect(tokenCall.headers.Authorization).toBeUndefined()
    expect(JSON.parse(tokenCall.body)).toEqual({
      grant_type: "authorization_code",
      client_id: "cli_test123",
      client_secret: "secret_456",
      code: "the-code",
      redirect_uri: REDIRECT,
      code_verifier: "verifier-1",
    })

    // user_info is called with the freshly-minted user token.
    const infoCall = mockHttp.mock.calls[1][0]
    expect(infoCall.url).toBe("https://open.feishu.cn/open-apis/authen/v1/user_info")
    expect(infoCall.headers.Authorization).toBe("Bearer u-access-789")
  })
})

describe("handleLarkOAuth — error paths", () => {
  it("throws on malformed state", async () => {
    await expect(handleLarkOAuth("code", { state: "garbage" })).rejects.toThrow(/state malformed/i)
  })

  it("throws when adapter row is missing", async () => {
    mockGetAdapter.mockResolvedValueOnce(undefined)
    await expect(
      handleLarkOAuth("code", { state: buildLarkOAuthState("lk-missing", "x") })
    ).rejects.toThrow(/adapter lk-missing not found/i)
  })

  it("throws when adapter type is not lark", async () => {
    mockGetAdapter.mockResolvedValueOnce({ ...makeAdapterRow(), type: "slack" })
    await expect(
      handleLarkOAuth("code", { state: buildLarkOAuthState("lk-1", "x") })
    ).rejects.toThrow(/not a Lark adapter/)
  })

  it("throws when appId is missing from the keyring", async () => {
    mockGetAdapter.mockResolvedValueOnce(makeAdapterRow())
    mockKeyringGet.mockImplementation(async (_id: string, cred: string) =>
      cred === "appSecret" ? "secret_456" : null
    )
    await expect(
      handleLarkOAuth("code", { state: buildLarkOAuthState("lk-1", "x") })
    ).rejects.toThrow(/appId not found in keyring/i)
  })

  it("throws when app secret is not in keyring", async () => {
    mockGetAdapter.mockResolvedValueOnce(makeAdapterRow())
    mockKeyringGet.mockImplementation(async (_id: string, cred: string) =>
      cred === "appId" ? "cli_test123" : null
    )
    await expect(
      handleLarkOAuth("code", { state: buildLarkOAuthState("lk-1", "x") })
    ).rejects.toThrow(/app secret not found in keyring/i)
  })

  it("throws when there is no matching pending authorization", async () => {
    // getLarkOAuthPending returns undefined (default) — session expired.
    mockGetAdapter.mockResolvedValueOnce(makeAdapterRow())
    await expect(
      handleLarkOAuth("code", { state: buildLarkOAuthState("lk-1", "x") })
    ).rejects.toThrow(/no matching pending authorization/i)
  })

  it("throws when the pending state does not match the redirect state", async () => {
    primePending(buildLarkOAuthState("lk-1", "authorized-nonce"))
    mockGetAdapter.mockResolvedValueOnce(makeAdapterRow())
    await expect(
      handleLarkOAuth("code", { state: buildLarkOAuthState("lk-1", "tampered-nonce") })
    ).rejects.toThrow(/no matching pending authorization/i)
  })

  it("propagates Lark's error from the v2 token endpoint", async () => {
    const state = buildLarkOAuthState("lk-1", "x")
    primePending(state)
    mockGetAdapter.mockResolvedValueOnce(makeAdapterRow())
    mockHttp.mockResolvedValueOnce({
      status: 200,
      headers: {},
      body: JSON.stringify({
        code: 20050,
        error: "invalid_grant",
        error_description: "auth code expired",
      }),
    })
    await expect(handleLarkOAuth("code", { state })).rejects.toThrow(/auth code expired/)
  })
})

describe("handleLarkOAuth — a link issued to one person", () => {
  it("records the person's authorization without changing who the connector is signed in as", async () => {
    const state = buildLarkOAuthState("lk-1", "link")
    primePending(state, ALICE)
    mockGetAdapter.mockResolvedValueOnce({
      ...makeAdapterRow(),
      settings: { appId: "cli_test123", connectedUser: { openId: "ou_owner" } },
    })
    mockHttp.mockResolvedValueOnce(tokenV2Response()).mockResolvedValueOnce(userInfoResponse())
    await handleLarkOAuth("code", { state })
    expect(connectorsLarkUserAuth).toHaveBeenCalledWith({
      action: "snapshot",
      adapterId: "lk-1",
      principal: ALICE,
    })
    expect(connectorsLarkUserAuth).toHaveBeenCalledWith(
      expect.objectContaining({ action: "authorize", principal: ALICE, pendingState: state })
    )
    const patch = mockUpdateAdapter.mock.calls[0][1]
    expect(patch.settings.connectedUser).toEqual({ openId: "ou_owner" })
    expect(patch.settings.connectedScopes).toBeUndefined()
    expect(patch.settings.authorizedUsers[ALICE].openId).toBe("ou_alice")
    expect(reconcileLarkConnection).toHaveBeenCalledWith("lk-1", ALICE)
  })

  it("refuses a link opened by someone else before writing anything", async () => {
    const state = buildLarkOAuthState("lk-1", "forwarded")
    primePending(state, BOB)
    mockGetAdapter.mockResolvedValueOnce(makeAdapterRow())
    mockHttp.mockResolvedValueOnce(tokenV2Response()).mockResolvedValueOnce(userInfoResponse())
    await expect(handleLarkOAuth("code", { state })).rejects.toThrow("lark_auth_wrong_person")
    expect(connectorsLarkUserAuth).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "authorize" })
    )
    expect(mockUpdateAdapter).not.toHaveBeenCalled()
  })

  it("cannot revive a link issued before that person's authorization changed", async () => {
    const state = buildLarkOAuthState("lk-1", "pre-revoke")
    primePending(state, ALICE)
    mockGetAdapter.mockResolvedValue(makeAdapterRow())
    ;(connectorsLarkUserAuth as jest.Mock).mockResolvedValueOnce({
      authorizationEpoch: "revoked-epoch",
    })
    await expect(handleLarkOAuth("old-code", { state })).rejects.toThrow("lark_auth_stale")
    expect(mockHttp).not.toHaveBeenCalled()
    expect(connectorsLarkUserAuth).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "authorize" })
    )
  })
})
