import { FakeOAuthTransport } from "../../../test-support/oauth-transport.ts"
import { test } from "node:test"
import assert from "node:assert/strict"
import { runFlow } from "../../../mcp-oauth-helper.mjs"

test("runFlow rejects stdio servers as unsupported", async () => {
  const out = await runFlow({ server: { transport: "stdio", config: {} }, mode: "authenticate" })
  assert.equal(out.result.ok, false)
  assert.equal(out.result.status, "unsupported")
})

test("runFlow blocks a private endpoint before starting the callback server", async () => {
  let callbackStarted = false
  const out = await runFlow(
    { server: { transport: "http", config: { url: "https://127.0.0.1/mcp" } } },
    {
      startCallbackServer: async () => {
        callbackStarted = true
        throw new Error("must not run")
      },
    }
  )
  assert.equal(out.result.ok, false)
  assert.match(out.result.message, /egress blocked/)
  assert.equal(callbackStarted, false)
})

test("runFlow returns authorized when the stored token already connects", async () => {
  // Inject fakes so no sockets / browser are touched.
  const fakeSdk = {
    Client: class {
      async connect() {
        return undefined
      }
      async close() {
        return undefined
      }
    },
    StreamableHTTPClientTransport: class extends FakeOAuthTransport {
      finishAuth: (code: string) => Promise<void>
      constructor() {
        super()
        this.finishAuth = async () => undefined
      }
    },
    SSEClientTransport: class extends FakeOAuthTransport {},
  }
  const callback = {
    redirectUrl: "http://127.0.0.1:1/callback",
    waitForCode: async () => ({ code: "x" }),
    close: () => undefined,
  }
  const out = await runFlow(
    {
      server: { transport: "http", config: { url: "https://x/mcp" } },
      entry: { tokens: { access_token: "t", token_type: "Bearer" } },
      mode: "authenticate",
    },
    {
      sdk: fakeSdk,
      startCallbackServer: async () => callback,
      openBrowser: () => undefined,
      onAuthUrl: () => undefined,
    }
  )
  assert.equal(out.result.ok, true)
  assert.equal(out.result.status, "authorized")
})

test("runFlow completes the authorization-code exchange on UnauthorizedError", async () => {
  let connects = 0
  const fakeSdk = {
    Client: class {
      async connect() {
        connects += 1
        if (connects === 1) {
          const err = new Error("needs auth")
          err.name = "UnauthorizedError"
          throw err
        }
        return undefined
      }
      async close() {
        return undefined
      }
    },
    StreamableHTTPClientTransport: class extends FakeOAuthTransport {
      finishAuthCalled: boolean
      finishAuth: (code: string) => Promise<void>
      constructor() {
        super()
        this.finishAuthCalled = false
        this.finishAuth = async () => {
          this.finishAuthCalled = true
        }
      }
    },
    SSEClientTransport: class extends FakeOAuthTransport {},
  }
  let opened = false
  const callback = {
    redirectUrl: "http://127.0.0.1:1/callback",
    waitForCode: async () => ({ code: "authcode", state: "VALID" }),
    close: () => undefined,
  }
  const out = await runFlow(
    {
      server: { transport: "http", config: { url: "https://x/mcp" } },
      entry: {},
      mode: "authenticate",
    },
    {
      sdk: fakeSdk,
      randomState: () => "VALID",
      startCallbackServer: async () => callback,
      openBrowser: () => {
        opened = true
      },
      onAuthUrl: () => undefined,
    }
  )
  assert.equal(out.result.status, "authorized")
  assert.equal(opened, false) // The fake never invokes redirectToAuthorization.
  assert.equal(connects, 2) // initial (throws) + post-finishAuth reconnect
})

for (const returnedState of [undefined, "", "WRONG"]) {
  test(`runFlow rejects callback state ${JSON.stringify(returnedState)}`, async () => {
    const fakeSdk = {
      Client: class {
        async connect() {
          const err = new Error("unauthorized")
          err.name = "UnauthorizedError"
          throw err
        }
        async close() {}
      },
      StreamableHTTPClientTransport: class extends FakeOAuthTransport {
        finishAuth: (code: string) => Promise<void>
        constructor() {
          super()
          this.finishAuth = async () => undefined
        }
      },
      SSEClientTransport: class extends FakeOAuthTransport {},
    }
    const out = await runFlow(
      {
        server: { transport: "http", config: { url: "https://x" } },
        entry: {},
        mode: "authenticate",
      },
      {
        sdk: fakeSdk,
        startCallbackServer: async () => ({
          redirectUrl: "http://127.0.0.1:1/callback",
          waitForCode: async () => ({ code: "c", state: returnedState }),
          close: () => undefined,
        }),
        openBrowser: () => undefined,
        onAuthUrl: () => undefined,
        randomState: () => "EXPECTED",
      }
    )
    assert.equal(out.result.ok, false)
    assert.match(out.result.message, /CSRF/)
  })
}

for (const challenge of [false, true]) {
  test(`real MCP client keeps configured scope through discovery and registration (challenge=${challenge})`, async () => {
    let registration: Record<string, unknown> | undefined
    let consent: string | undefined
    const server = {
      transport: "http",
      config: { url: "https://mcp.example/mcp", scope: "treg:catalog" },
    }
    const out = await runFlow(
      { server, mode: "authenticate" },
      {
        startCallbackServer: async () => ({
          redirectUrl: "http://127.0.0.1:1234/callback",
          waitForCode: async () => ({ error: "access_denied" }),
          close() {},
        }),
        onAuthUrl: () => undefined,
        openBrowser(url) {
          consent = url
        },
        createEgressGuard: () => ({
          async close() {},
          async fetch(input, init) {
            const url = new URL(input instanceof Request ? input.url : input)
            if (url.pathname === "/mcp")
              return new Response(null, {
                status: 401,
                headers: {
                  "WWW-Authenticate": challenge ? 'Bearer scope="treg:catalog extra"' : "Bearer",
                },
              })
            if (url.pathname.startsWith("/.well-known/oauth-protected-resource"))
              return Response.json({
                resource: server.config.url,
                authorization_servers: ["https://auth.example"],
                scopes_supported: ["treg:catalog", "extra"],
              })
            if (url.pathname === "/.well-known/oauth-authorization-server")
              return Response.json({
                issuer: "https://auth.example",
                authorization_endpoint: "https://auth.example/authorize",
                token_endpoint: "https://auth.example/token",
                registration_endpoint: "https://auth.example/clients/new",
                response_types_supported: ["code"],
                code_challenge_methods_supported: ["S256"],
              })
            if (url.pathname === "/clients/new") {
              registration = JSON.parse(String(init?.body))
              return Response.json({ ...registration, client_id: "local-test" }, { status: 201 })
            }
            throw new Error("Unexpected route " + url.pathname)
          },
        }),
      }
    )
    assert.equal(out.result.status, "denied", out.result.message)
    assert.equal(registration?.scope, "treg:catalog")
    const params = new URL(consent!).searchParams
    assert.deepEqual(params.getAll("scope"), ["treg:catalog"])
    assert.equal(params.get("client_id"), "local-test")
    assert.equal(params.get("code_challenge_method"), "S256")
  })
}

test("real StreamableHTTPClientTransport completes full code exchange without 'already started!' error", async () => {
  const server = {
    transport: "http",
    config: { url: "https://mcp.example/mcp" },
  }
  let capturedState: string | undefined
  let initializeAuthHeader: string | null = null
  const out = await runFlow(
    { server, mode: "authenticate" },
    {
      startCallbackServer: async () => ({
        redirectUrl: "http://127.0.0.1:1234/callback",
        waitForCode: async () => ({ code: "good-code", state: capturedState }),
        close() {},
      }),
      onAuthUrl: () => undefined,
      openBrowser(url) {
        capturedState = new URL(url).searchParams.get("state") ?? undefined
      },
      createEgressGuard: () => ({
        async close() {},
        async fetch(input, init) {
          const url = new URL(input instanceof Request ? input.url : input)
          const headers = new Headers(input instanceof Request ? input.headers : init?.headers)
          if (url.pathname === "/mcp") {
            const auth = headers.get("authorization")
            if (auth !== "Bearer fresh-access-token") {
              return new Response(null, { status: 401, headers: { "WWW-Authenticate": "Bearer" } })
            }
            const method = (input instanceof Request ? input.method : init?.method) ?? "GET"
            if (method === "GET") return new Response(null, { status: 405 })
            const rawBody = input instanceof Request ? await input.text() : String(init?.body ?? "")
            const rpc = JSON.parse(rawBody) as { id?: number; method?: string }
            if (rpc.method === "initialize") {
              initializeAuthHeader = auth
              return Response.json({
                jsonrpc: "2.0",
                id: rpc.id,
                result: {
                  protocolVersion: "2025-11-25",
                  capabilities: {},
                  serverInfo: { name: "test-mcp", version: "1.0.0" },
                },
              })
            }
            return new Response(null, { status: 202 })
          }
          if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
            return Response.json({
              resource: server.config.url,
              authorization_servers: ["https://auth.example"],
            })
          }
          if (url.pathname === "/.well-known/oauth-authorization-server") {
            return Response.json({
              issuer: "https://auth.example",
              authorization_endpoint: "https://auth.example/authorize",
              token_endpoint: "https://auth.example/token",
              registration_endpoint: "https://auth.example/clients/new",
              response_types_supported: ["code"],
              code_challenge_methods_supported: ["S256"],
            })
          }
          if (url.pathname === "/clients/new") {
            const body = JSON.parse(String(init?.body))
            return Response.json({ ...body, client_id: "real-sdk-client" }, { status: 201 })
          }
          if (url.pathname === "/token") {
            return Response.json({
              access_token: "fresh-access-token",
              token_type: "Bearer",
              expires_in: 3600,
              refresh_token: "fresh-refresh-token",
            })
          }
          throw new Error("Unexpected route " + url.pathname)
        },
      }),
    }
  )
  assert.equal(out.result.ok, true, out.result.message)
  assert.equal(out.result.status, "authorized")
  assert.equal(out.entry?.tokens?.access_token, "fresh-access-token")
  assert.equal(initializeAuthHeader, "Bearer fresh-access-token")
})

test("runFlow refresh mode does not bind callback server or emit onAuthUrl", async () => {
  let callbackStarted = false
  let emittedAuthUrl = false
  const fakeSdk = {
    Client: class {
      async connect() {
        const err = new Error("needs auth")
        err.name = "UnauthorizedError"
        throw err
      }
      async close() {}
    },
    StreamableHTTPClientTransport: class extends FakeOAuthTransport {},
    SSEClientTransport: class extends FakeOAuthTransport {},
  }
  const out = await runFlow(
    {
      server: { transport: "http", config: { url: "https://mcp.example/mcp" } },
      entry: {},
      mode: "refresh",
    },
    {
      sdk: fakeSdk,
      startCallbackServer: async () => {
        callbackStarted = true
        throw new Error("must not bind callback server on refresh")
      },
      onAuthUrl: () => {
        emittedAuthUrl = true
      },
    }
  )
  assert.equal(out.result.ok, false)
  assert.equal(callbackStarted, false)
  assert.equal(emittedAuthUrl, false)
})
