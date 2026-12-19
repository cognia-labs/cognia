import type { AuthState } from "./types.ts"
import { test } from "node:test"
import assert from "node:assert/strict"
import { randomState, buildProvider } from "../../../mcp-oauth-helper.mjs"

test("randomState returns a fresh 64-character hex value for each authorization", () => {
  const first = randomState()
  const second = randomState()
  assert.match(first, /^[0-9a-f]{64}$/)
  assert.match(second, /^[0-9a-f]{64}$/)
  assert.notEqual(first, second)
})

test("buildProvider reads/writes the seeded state and stamps expiry", (t) => {
  t.mock.method(Date, "now", () => 1_800_000_000_000)
  const state: AuthState = { tokens: { access_token: "seed", token_type: "Bearer" } }
  const provider = buildProvider(state, {
    redirectUrl: "http://127.0.0.1:1/callback",
    state: "csrf",
  })
  assert.equal(provider.redirectUrl, "http://127.0.0.1:1/callback")
  assert.equal(provider.state(), "csrf")
  assert.deepEqual(provider.tokens(), { access_token: "seed", token_type: "Bearer" })

  provider.saveClientInformation({ client_id: "c" })
  assert.deepEqual(state.clientInformation, { client_id: "c" })

  provider.saveCodeVerifier("v")
  assert.equal(provider.codeVerifier(), "v")

  provider.saveTokens({ access_token: "new", token_type: "Bearer", expires_in: 100 })
  assert.equal(state.tokens!.access_token, "new")
  assert.equal(state.codeVerifier, undefined) // cleared on token save
  assert.equal(state.expiresAtMs, 1_800_000_100_000)

  // A later refresh replaces the expiry using that save's clock and lifetime.
  t.mock.method(Date, "now", () => 1_800_000_050_000)
  provider.saveTokens({ access_token: "refreshed", token_type: "Bearer", expires_in: 20 })
  assert.equal(state.expiresAtMs, 1_800_000_070_000)
  provider.saveTokens({ access_token: "expired", token_type: "Bearer", expires_in: 0 })
  assert.equal(state.expiresAtMs, 1_800_000_050_000)
})

test("buildProvider.codeVerifier throws when none is saved", () => {
  const provider = buildProvider({}, { redirectUrl: "http://x/callback" })
  assert.throws(() => provider.codeVerifier(), /No PKCE code verifier/)
})

test("a scoped flow refuses extra grant scopes before use or persistence", () => {
  const grant = { access_token: "fixture", token_type: "Bearer", scope: "catalog other" }
  const state: AuthState = { tokens: grant }
  const provider = buildProvider(state, {
    redirectUrl: "http://localhost/callback",
    scope: "catalog",
  })
  assert.equal(provider.tokens(), undefined)
  delete state.tokens
  assert.throws(() => provider.saveTokens(grant), /scope/i)
  assert.equal(state.tokens, undefined)
  provider.saveTokens({ ...grant, scope: "catalog" })
  assert.equal(provider.tokens()?.scope, "catalog")
})

test("buildProvider supports discoveryState persistence and invalidateCredentials", () => {
  const state: AuthState = {
    tokens: { access_token: "t", token_type: "Bearer" },
    clientInformation: { client_id: "cid" },
    codeVerifier: "ver",
    expiresAtMs: 1234,
  }
  const provider = buildProvider(state, { redirectUrl: "http://127.0.0.1/callback" })
  const discovery = { authorizationServerUrl: "https://auth.example" } as never
  provider.saveDiscoveryState(discovery)
  assert.deepEqual(provider.discoveryState(), discovery)

  provider.invalidateCredentials("tokens")
  assert.equal(state.tokens, undefined)
  assert.equal(state.expiresAtMs, undefined)
  assert.equal(state.clientInformation?.client_id, "cid")

  provider.invalidateCredentials("all")
  assert.equal(state.clientInformation, undefined)
  assert.equal(state.codeVerifier, undefined)
  assert.equal(state.discoveryState, undefined)
})

test("buildProvider exposes validated CIMD clientMetadataUrl (SEP-991)", () => {
  const provider = buildProvider(
    {},
    {
      redirectUrl: "http://127.0.0.1/callback",
      clientMetadataUrl: "https://client.example/.well-known/oauth-client.json",
    }
  )
  assert.equal(provider.clientMetadataUrl, "https://client.example/.well-known/oauth-client.json")
  const withoutCimd = buildProvider({}, { redirectUrl: "http://127.0.0.1/callback" })
  assert.equal("clientMetadataUrl" in withoutCimd, false)
})
