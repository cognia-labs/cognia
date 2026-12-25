import type { TransportOptions, OAuthTransport } from "./types.ts"
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js"
import { FakeOAuthTransport } from "../../../test-support/oauth-transport.ts"
import { test } from "node:test"
import assert from "node:assert/strict"
import {
  prepareHeadlessFlow,
  completeHeadlessFlow,
  revokeHeadlessGrant,
} from "../../../mcp-oauth-helper.mjs"

test("prepareHeadlessFlow returns a resumable authorization URL and PKCE entry", async () => {
  const fakeSdk = {
    Client: class {
      async connect(transport: OAuthTransport & { provider: OAuthClientProvider }) {
        await transport.provider.redirectToAuthorization(new URL("https://issuer.example/auth"))
        await transport.provider.saveCodeVerifier("pkce-verifier")
        const error = new Error("unauthorized")
        error.name = "UnauthorizedError"
        throw error
      }
      async close() {}
    },
    StreamableHTTPClientTransport: class extends FakeOAuthTransport {
      provider: OAuthClientProvider
      constructor(_url: URL, options?: TransportOptions) {
        super()
        this.provider = options!.authProvider!
      }
    },
    SSEClientTransport: class extends FakeOAuthTransport {},
  }
  const out = await prepareHeadlessFlow(
    {
      server: {
        transport: "http",
        config: { url: "https://mcp.example/rpc", scopes: ["catalog", "read"] },
      },
      entry: {},
      redirectUrl: "http://localhost:3000/integrations/mcp/oauth/callback",
      state: "a".repeat(64),
    },
    { sdk: fakeSdk }
  )

  assert.equal(out.result.status, "pending")
  assert.equal(out.authorizationUrl, "https://issuer.example/auth?scope=catalog+read")
  assert.equal(out.entry!.codeVerifier, "pkce-verifier")
})

test("completeHeadlessFlow exchanges the code with the persisted PKCE state", async () => {
  let finishedWith
  const fakeSdk = {
    Client: class {
      async connect() {}
      async close() {}
    },
    StreamableHTTPClientTransport: class extends FakeOAuthTransport {
      finishAuth: (code: string) => Promise<void>
      constructor(_url: URL, options?: TransportOptions) {
        super()
        this.finishAuth = async (code: string) => {
          finishedWith = code
          await options!.authProvider!.saveTokens({
            access_token: "token",
            token_type: "Bearer",
            expires_in: 60,
          })
        }
      }
    },
    SSEClientTransport: class extends FakeOAuthTransport {},
  }
  const out = await completeHeadlessFlow(
    {
      server: { transport: "http", config: { url: "https://mcp.example/rpc" } },
      entry: { codeVerifier: "pkce-verifier" },
      redirectUrl: "https://brain.example/integrations/mcp/oauth/callback",
      state: "b".repeat(64),
      code: "authorization-code",
    },
    { sdk: fakeSdk }
  )

  assert.equal(finishedWith, "authorization-code")
  assert.equal(out.result.status, "authorized")
  assert.equal(out.entry!.tokens!.access_token, "token")
  assert.equal(out.entry!.codeVerifier, undefined)
})

test("Headless stages reject malformed resumable inputs before loading the SDK", async () => {
  const server = { transport: "http", config: { url: "https://mcp.example/rpc" } }
  const invalidState = await prepareHeadlessFlow({
    server,
    entry: {},
    redirectUrl: "https://brain.example/integrations/mcp/oauth/callback",
    state: "short",
  })
  const invalidCode = await completeHeadlessFlow({
    server,
    entry: {},
    redirectUrl: "https://brain.example/integrations/mcp/oauth/callback",
    state: "c".repeat(64),
    code: "",
  })

  assert.match(invalidState.result.message, /256-bit OAuth state/)
  assert.match(invalidCode.result.message, /authorization code/)
})

test("prepareHeadlessFlow rejects unsupported transports and unsafe redirects", async () => {
  const stdio = await prepareHeadlessFlow({
    server: { transport: "stdio", config: {} },
    entry: {},
    redirectUrl: "https://brain.example/integrations/mcp/oauth/callback",
    state: "d".repeat(64),
  })
  const unsafeRedirect = await prepareHeadlessFlow({
    server: { transport: "http", config: { url: "https://mcp.example/rpc" } },
    entry: {},
    redirectUrl: "http://brain.example/integrations/mcp/oauth/callback",
    state: "e".repeat(64),
  })

  assert.equal(stdio.result.status, "unsupported")
  assert.match(unsafeRedirect.result.message, /redirect requires HTTPS/)
})

test("prepareHeadlessFlow reports non-auth failures and missing authorization URLs", async () => {
  const server = { transport: "http", config: { url: "https://mcp.example/rpc" } }
  const makeSdk = (error: Error) => ({
    Client: class {
      async connect() {
        throw error
      }
      async close() {}
    },
    StreamableHTTPClientTransport: class extends FakeOAuthTransport {},
    SSEClientTransport: class extends FakeOAuthTransport {},
  })
  const input = {
    server,
    entry: {},
    redirectUrl: "https://brain.example/integrations/mcp/oauth/callback",
    state: "f".repeat(64),
  }
  const connectionFailure = await prepareHeadlessFlow(input, {
    sdk: makeSdk(new Error("network down")),
  })
  const unauthorized = new Error("authorization required")
  unauthorized.name = "UnauthorizedError"
  const missingUrl = await prepareHeadlessFlow(input, { sdk: makeSdk(unauthorized) })

  assert.match(connectionFailure.result.message, /connect failed: network down/)
  assert.match(missingUrl.result.message, /no authorization URL/)
})

test("completeHeadlessFlow rejects transports without an authorization-code exchange", async () => {
  const fakeSdk = {
    Client: class {
      async connect() {
        assert.fail("missing finishAuth must prevent connection")
      }
      async close() {}
    },
    StreamableHTTPClientTransport: class extends FakeOAuthTransport {},
    SSEClientTransport: class extends FakeOAuthTransport {},
  }
  const out = await completeHeadlessFlow(
    {
      server: { transport: "http", config: { url: "https://mcp.example/rpc" } },
      entry: { codeVerifier: "pkce-verifier" },
      redirectUrl: "https://brain.example/integrations/mcp/oauth/callback",
      state: "1".repeat(64),
      code: "authorization-code",
    },
    { sdk: fakeSdk }
  )

  assert.match(out.result.message, /transport has no finishAuth/)
})

const signInSdk = (seen: { registration?: unknown }) => ({
  Client: class {
    async connect(transport: OAuthTransport & { provider: OAuthClientProvider }) {
      seen.registration = await transport.provider.clientInformation()
      await transport.provider.redirectToAuthorization(new URL("http://127.0.0.1:7001/authorize"))
      const error = new Error("unauthorized")
      error.name = "UnauthorizedError"
      throw error
    }
    async close() {}
  },
  StreamableHTTPClientTransport: class extends FakeOAuthTransport {
    provider: OAuthClientProvider
    constructor(_url: URL, options?: TransportOptions) {
      super()
      this.provider = options!.authProvider!
    }
  },
  SSEClientTransport: class extends FakeOAuthTransport {},
})

test("a sign-in that comes back somewhere else registers again", async () => {
  const clientInformation = {
    client_id: "first-device",
    redirect_uris: ["http://127.0.0.1:50001/callback"],
  }
  const server = {
    transport: "http",
    config: { url: "http://127.0.0.1:7001/mcp", trustedOrigin: "http://127.0.0.1:7001" },
  }
  for (const [redirectUrl, kept] of [
    ["http://127.0.0.1:50001/callback", true],
    ["http://127.0.0.1:50002/callback", false],
  ] as const) {
    const seen: { registration?: unknown } = {}
    const out = await prepareHeadlessFlow(
      { server, entry: { clientInformation }, redirectUrl, state: "b".repeat(64) },
      { sdk: signInSdk(seen) }
    )
    assert.equal(out.result.status, "pending")
    assert.deepEqual(seen.registration, kept ? clientInformation : undefined)
  }
})

test("a confirmed private origin does not open the network to the sign-in address", async () => {
  const sdk = signInSdk({})
  const out = await prepareHeadlessFlow(
    {
      server: {
        transport: "http",
        config: { url: "http://127.0.0.1:7001/mcp", trustedOrigin: "http://127.0.0.1:7001" },
      },
      entry: {},
      redirectUrl: "http://127.0.0.1:50001/callback",
      state: "c".repeat(64),
    },
    {
      sdk: {
        ...sdk,
        Client: class {
          async connect(transport: OAuthTransport & { provider: OAuthClientProvider }) {
            await transport.provider.redirectToAuthorization(new URL("http://192.168.1.1/admin"))
          }
          async close() {}
        },
      },
    }
  )
  assert.equal(out.result.status, "error")
  assert.match(out.result.message, /require HTTPS|private or reserved/)
})

test("revokeHeadlessGrant sends the token to the address the server named", async () => {
  const calls: Array<{ url: string; body: string }> = []
  const input = {
    server: {
      transport: "http",
      config: { url: "http://127.0.0.1:7001/mcp", trustedOrigin: "http://127.0.0.1:7001" },
    },
    entry: {
      tokens: { access_token: "secret", token_type: "bearer" },
      clientInformation: { client_id: "client" },
      discoveryState: {
        authorizationServerMetadata: { revocation_endpoint: "http://127.0.0.1:7001/oauth/revoke" },
      },
    },
  }
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), body: String(init.body) })
    return new Response(null, { status: 200 })
  }) as unknown as typeof fetch
  const done = await revokeHeadlessGrant(input, { fetchImpl })
  assert.equal(done.result.ok, true)
  assert.deepEqual(calls, [
    { url: "http://127.0.0.1:7001/oauth/revoke", body: "token=secret&client_id=client" },
  ])

  const without = await revokeHeadlessGrant({ ...input, entry: { tokens: input.entry.tokens } })
  assert.equal(without.result.ok, false)
  const elsewhere = structuredClone(input)
  elsewhere.entry.discoveryState.authorizationServerMetadata.revocation_endpoint =
    "http://10.0.0.1/revoke"
  assert.equal((await revokeHeadlessGrant(elsewhere, { fetchImpl })).result.ok, false)
  assert.equal(calls.length, 1)
})
