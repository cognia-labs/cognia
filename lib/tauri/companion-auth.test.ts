import { decodePairPayload, encodePairPayload } from "@/lib/qr/pair-payload"
import { testRoom } from "@/lib/signaling/testing/room"
import {
  authConfigCollaborationServiceUrl,
  authConfigIssuerKind,
  authConfigWebOrigin,
  authConfigSocialProviders,
  clearCompanionAccessTokens,
  CompanionApiError,
  companionAuthorizationHeaders,
  companionErrorCode,
  devicePlatformLabel,
  fetchCompanionAuthConfig,
  isMultiTenantAuthConfig,
  invalidateCompanionAccessToken,
  issueSocketTicket,
  parseCompanionAuthConfig,
  registerCompanionDevice,
  registerCompanionWorker,
  reportedHostName,
  sendWithCompanionAuthorization,
  type AuthFetcher,
} from "./companion-auth"
import {
  __resetHostContractsForTests,
  hostAllowsRequestHeader,
  hostContractVerdict,
} from "./companion-contract"
import { COMPANION_CONTRACT_VERSION } from "./command-descriptors"

function unsignedToken(payload: Record<string, unknown>): string {
  return `header.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.signature`
}

describe("companion auth lifecycle", () => {
  afterEach(() => __resetHostContractsForTests())

  afterEach(() => clearCompanionAccessTokens())

  it("keeps bearer credentials out of the pairing payload", () => {
    const encoded = encodePairPayload({
      baseUrl: "https://host.test",
      mode: "owner-invitation",
      invitation: "one-time",
      hostId: "host-a",
      tenantId: "tenant-a",
      expiresAt: Date.now() + 60_000,
      serverVersion: "1.0.0",
      fingerprint: "abc",
    })
    expect(encoded).not.toContain("Bearer")
    expect(decodePairPayload(encoded).kind).toBe("ok")
  })

  it("binds browser socket ticket requests to a session", async () => {
    const fetcher = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ ticket: "once", expiresIn: 60 }),
    })

    await issueSocketTicket(
      {
        baseUrl: "https://host.test",
        serviceToken: "service-token",
        deviceId: "device-a",
        serverVersion: "1.0.0",
      },
      { channel: "browser", sessionId: "session-a" },
      fetcher
    )

    expect(JSON.parse(fetcher.mock.calls[0][1].body)).toEqual({
      channel: "browser",
      sessionId: "session-a",
    })
  })

  it("rejects an empty browser session before making a request", async () => {
    const fetcher = jest.fn()

    await expect(
      issueSocketTicket(
        {
          baseUrl: "https://host.test",
          serviceToken: "service-token",
          deviceId: "device-a",
          serverVersion: "1.0.0",
        },
        { channel: "browser", sessionId: " " },
        fetcher
      )
    ).rejects.toThrow("browser socket tickets require a sessionId")
    expect(fetcher).not.toHaveBeenCalled()
  })

  // Two refusals can share a status and a shape but need opposite remedies: a
  // missing capability wants a grant from an owner, a host-wide switch wants
  // the switch. Callers were left string-matching English server copy to tell
  // them apart — `lib/terminal/host-state.ts` classifies on the code instead.
  it("reads the code and detail out of a problem document", async () => {
    const fetcher = jest.fn().mockResolvedValue({
      ok: false,
      status: 403,
      json: async () => ({
        type: "https://cognia.dev/problems/terminal_remote_access_disabled",
        title: "Forbidden",
        status: 403,
        detail: "remote terminal access is disabled on this host",
        code: "terminal_remote_access_disabled",
        requestId: "req-1",
        retryable: false,
        details: {},
      }),
    })

    const error = await issueSocketTicket(
      {
        baseUrl: "https://host.test",
        serviceToken: "service-token",
        deviceId: "device-a",
        serverVersion: "1.0.0",
      },
      "terminal",
      fetcher
    ).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(CompanionApiError)
    expect(companionErrorCode(error)).toBe("terminal_remote_access_disabled")
    expect((error as CompanionApiError).message).toBe(
      "remote terminal access is disabled on this host"
    )
  })

  it("carries the refusal code alongside the message", async () => {
    const fetcher = jest.fn().mockResolvedValue({
      ok: false,
      status: 403,
      json: async () => ({
        error: {
          code: "terminal_remote_access_disabled",
          message: "remote terminal access is disabled on this host",
        },
      }),
    })

    const error = await issueSocketTicket(
      {
        baseUrl: "https://host.test",
        serviceToken: "service-token",
        deviceId: "device-a",
        serverVersion: "1.0.0",
      },
      "terminal",
      fetcher
    ).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(CompanionApiError)
    expect(companionErrorCode(error)).toBe("terminal_remote_access_disabled")
    expect((error as Error).message).toBe("remote terminal access is disabled on this host")
    expect((error as CompanionApiError).status).toBe(403)
  })

  it.each([
    [503, false],
    [403, true],
  ])(
    "preserves Host retryability for a socket-ticket HTTP %s response",
    async (status, retryable) => {
      const fetcher = jest.fn().mockResolvedValue({
        ok: false,
        status,
        json: async () => ({
          type: "https://cognia.dev/problems/host_surface_forbidden",
          title: "Refused",
          status,
          detail: "refused",
          code: "host_surface_forbidden",
          requestId: "ticket-refused",
          retryable,
          details: {},
        }),
      })
      await expect(
        issueSocketTicket(
          {
            baseUrl: "https://host.test",
            serviceToken: "test",
            deviceId: "ada",
            serverVersion: "test",
          },
          "events",
          fetcher
        )
      ).rejects.toMatchObject({ status, retryable })
    }
  )

  it.each([408, 429, 503])(
    "retries legacy socket-ticket HTTP %s errors without a retryability field",
    async (status) => {
      const fetcher = jest.fn().mockResolvedValue({
        ok: false,
        status,
        json: async () => ({ error: { code: "temporarily_unavailable", message: "retry later" } }),
      })
      await expect(
        issueSocketTicket(
          {
            baseUrl: "https://host.test",
            serviceToken: "test",
            deviceId: "ada",
            serverVersion: "test",
          },
          "events",
          fetcher
        )
      ).rejects.toMatchObject({ status, retryable: true })
    }
  )

  it("reports no code when the host did not send one", async () => {
    const fetcher = jest.fn().mockResolvedValue({
      ok: false,
      status: 500,
      json: async () => null,
    })

    const error = await issueSocketTicket(
      {
        baseUrl: "https://host.test",
        serviceToken: "service-token",
        deviceId: "device-a",
        serverVersion: "1.0.0",
      },
      "terminal",
      fetcher
    ).catch((caught: unknown) => caught)

    expect(companionErrorCode(error)).toBe("")
    expect((error as Error).message).toBe("HTTP 500")
  })

  it("requests the dedicated worker socket channel without path credentials", async () => {
    const fetcher = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ ticket: "worker-once", expiresIn: 60 }),
    })

    await issueSocketTicket(
      {
        baseUrl: "https://host.test",
        serviceToken: "service-token",
        deviceId: "worker-a",
        serverVersion: "1.0.0",
      },
      "worker",
      fetcher
    )

    expect(JSON.parse(fetcher.mock.calls[0][1].body)).toEqual({ channel: "worker" })
    expect(fetcher.mock.calls[0][0]).toBe("https://host.test/api/auth/socket-ticket")
  })

  it("registers independent auth and signaling identities from canonical config", async () => {
    const hostId = "host-a"
    const tenantId = "local_acct_a"
    let issuedRoom: ReturnType<typeof testRoom> | undefined
    let challenge = 0
    const fetcher = jest.fn(async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname
      if (path === "/api/auth/config") {
        return Response.json({
          deploymentMode: "single-user",
          hostId,
          tenantId,
          // Version 5: the name the pairing is filed under, cleaned.
          hostName: "  Cloud\n\tbox ",
          signaling: {
            url: "wss://host.test/signaling",
            iceServers: [{ urls: ["stun:stun.example:3478"] }],
          },
        })
      }
      if (path === "/api/auth/device/challenge") {
        challenge += 1
        return Response.json({
          challengeId: `challenge-${challenge}`,
          nonce: `nonce-${challenge}`,
          expiresAt: Date.now() + 60_000,
        })
      }
      if (path === "/api/auth/device/register") {
        const body = JSON.parse(init.body as string)
        expect(body.publicKeyPem).toContain("BEGIN PUBLIC KEY")
        expect(body.signalingPublicKey).toMatch(/^[A-Za-z0-9_-]{87}$/)
        expect(body.publicKeyPem).not.toContain(body.signalingPublicKey)
        // ADR-0127: self-reported labels for the host's device-paired event
        // (this suite runs in the node env — no window ⇒ "unknown").
        expect(body.platform).toBe("unknown")
        expect(typeof body.appVersion).toBe("string")
        expect(body.appVersion.length).toBeGreaterThan(0)
        return Response.json({
          deviceId: body.deviceId,
          tenantId,
          role: "owner",
          serverVersion: "2.0.0",
          signaling: {
            rendezvousId: (issuedRoom = testRoom({ mobileSigningKey: body.signalingPublicKey }))
              .roomId,
            roomDescriptor: issuedRoom,
          },
        })
      }
      if (path === "/api/auth/token") {
        const payload = Buffer.from(JSON.stringify({ jti: "access-jti" })).toString("base64url")
        return Response.json({
          accessToken: `header.${payload}.signature`,
          expiresIn: 300,
          contractVersion: COMPANION_CONTRACT_VERSION,
          catalogHash: "a".repeat(64),
          allowedRequestHeaders: ["authorization", "DPoP", "traceparent"],
        })
      }
      throw new Error(`unexpected request ${path}`)
    }) as unknown as AuthFetcher

    const config = await registerCompanionDevice(
      {
        baseUrl: "https://host.test",
        mode: "owner-invitation",
        invitation: "one-time",
        hostId,
        tenantId,
        displayName: "Browser",
        serverVersion: "1.0.0",
      },
      fetcher
    )

    expect(config).toMatchObject({
      deviceId: expect.any(String),
      tenantId,
      serverVersion: "2.0.0",
      rendezvousId: issuedRoom!.roomId,
      signalingUrl: "wss://host.test/signaling",
      iceServers: [{ urls: ["stun:stun.example:3478"] }],
      signalingPrivateKeyJwk: expect.objectContaining({ d: expect.any(String) }),
      hostName: "Cloud box",
    })
    expect(fetcher).toHaveBeenCalledTimes(5)
    // The token is the device handshake: the Host named this client's
    // contract, so the pairing is judged compatible before any command.
    expect(hostContractVerdict(config.deviceId)).toEqual({
      state: "compatible",
      contractVersion: COMPANION_CONTRACT_VERSION,
      catalogHash: "a".repeat(64),
    })
    // It also named the headers its CORS preflight allows.
    expect(hostAllowsRequestHeader(config.deviceId, "traceparent")).toBe(true)
    expect(hostAllowsRequestHeader(config.deviceId, "dpop")).toBe(true)
    expect(hostAllowsRequestHeader(config.deviceId, "x-unlisted")).toBe(false)
  })

  it("registers worker enrollment with only the dedicated worker capability", async () => {
    let challenge = 0
    const fetcher = jest.fn(async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname
      if (path === "/api/auth/device/challenge") {
        challenge += 1
        return Response.json({
          challengeId: `challenge-${challenge}`,
          nonce: `nonce-${challenge}`,
          expiresAt: Date.now() + 60_000,
        })
      }
      if (path === "/api/auth/worker/register") {
        const body = JSON.parse(init.body as string)
        expect(body.enrollment).toBe("one-time-worker")
        return Response.json({
          deviceId: body.deviceId,
          tenantId: "tenant-a",
          role: "member",
          capabilities: ["agent.worker"],
          serverVersion: "1.0.0",
        })
      }
      if (path === "/api/auth/token") {
        return Response.json({
          accessToken: unsignedToken({ jti: "worker-token" }),
          expiresIn: 300,
        })
      }
      throw new Error(`unexpected ${path}`)
    })

    const registered = await registerCompanionWorker(
      {
        baseUrl: "https://host.test",
        tenantId: "tenant-a",
        enrollment: "one-time-worker",
        displayName: "Worker A",
      },
      fetcher
    )

    expect(registered).toMatchObject({ tenantId: "tenant-a", serverVersion: "1.0.0" })
    expect(registered.devicePrivateKeyJwk).toBeDefined()
    // A Host whose token names no contract is an older Host, and older is
    // incompatible: the hard cut leaves no contract the two share.
    expect(hostContractVerdict(registered.deviceId)).toEqual({
      state: "incompatible",
      hostContractVersion: null,
      clientContractVersion: COMPANION_CONTRACT_VERSION,
    })
    // Nor does it name the headers its preflight allows: none beyond the old set.
    expect(hostAllowsRequestHeader(registered.deviceId, "traceparent")).toBe(false)
  })

  it("rejects a Host mismatch before generating or registering a device", async () => {
    const fetcher = jest.fn().mockResolvedValue(
      Response.json({
        deploymentMode: "single-user",
        hostId: "other-host",
        tenantId: "tenant-a",
        signaling: { url: "wss://host.test/signaling", iceServers: [] },
      })
    ) as unknown as AuthFetcher

    await expect(
      registerCompanionDevice(
        {
          baseUrl: "https://host.test",
          mode: "owner-invitation",
          invitation: "one-time",
          hostId: "expected-host",
          tenantId: "tenant-a",
          displayName: "Browser",
          serverVersion: "1.0.0",
        },
        fetcher
      )
    ).rejects.toThrow("pairing payload Host does not match server")
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it.each([
    ["issuer", { issuer: "https://wrong-id.test/oidc" }],
    ["resource", { resource: "https://wrong-api.test" }],
    ["client", { clientId: "wrong-web-client" }],
  ])("rejects an OIDC %s mismatch before device registration", async (_label, mismatch) => {
    const fetcher = jest.fn().mockResolvedValue(
      Response.json({
        deploymentMode: "multi-tenant",
        hostId: "host-a",
        oidc: {
          issuer: "https://id.test/oidc",
          audience: "https://api.test",
          webClientId: "web-client",
          scopes: ["openid", "brain:rpc"],
        },
        signaling: { url: "wss://host.test/signaling", iceServers: [] },
      })
    ) as unknown as AuthFetcher

    await expect(
      registerCompanionDevice(
        {
          baseUrl: "https://host.test",
          mode: "oidc",
          hostId: "host-a",
          tenantId: "tenant-a",
          displayName: "Browser",
          serverVersion: "1.0.0",
          oidc: {
            issuer: "https://id.test/oidc",
            resource: "https://api.test",
            clientId: "web-client",
            organizationId: "tenant-a",
            accessToken: "oidc-access",
            ...mismatch,
          },
        },
        fetcher
      )
    ).rejects.toThrow("OIDC session issuer, resource, or client does not match server config")
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it("accepts the native client the config announces, as the desktop and the CLI sign in", async () => {
    const fetcher = jest
      .fn()
      .mockResolvedValueOnce(
        Response.json({
          deploymentMode: "multi-tenant",
          hostId: "host-a",
          oidc: {
            issuer: "https://id.test/oidc",
            audience: "https://api.test",
            webClientId: "web-client",
            nativeClientId: "native-client",
            scopes: ["openid", "brain:rpc"],
          },
          signaling: { url: "wss://host.test/signaling", iceServers: [] },
        })
      )
      .mockRejectedValueOnce(new Error("challenge reached")) as unknown as AuthFetcher

    await expect(
      registerCompanionDevice(
        {
          baseUrl: "https://host.test",
          mode: "oidc",
          hostId: "host-a",
          tenantId: "tenant-a",
          displayName: "Cognia CLI",
          serverVersion: "1.0.0",
          oidc: {
            issuer: "https://id.test/oidc",
            resource: "https://api.test",
            clientId: "native-client",
            organizationId: "tenant-a",
            accessToken: "oidc-access",
          },
        },
        fetcher
      )
    ).rejects.toThrow("challenge reached")
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it("rejects an OIDC organization mismatch before device registration", async () => {
    const fetcher = jest.fn().mockResolvedValue(
      Response.json({
        deploymentMode: "multi-tenant",
        hostId: "host-a",
        oidc: {
          issuer: "https://id.test/oidc",
          audience: "https://api.test",
          webClientId: "web-client",
          scopes: ["openid", "brain:rpc"],
        },
        signaling: { url: "wss://host.test/signaling", iceServers: [] },
      })
    ) as unknown as AuthFetcher

    await expect(
      registerCompanionDevice(
        {
          baseUrl: "https://host.test",
          mode: "oidc",
          hostId: "host-a",
          tenantId: "tenant-a",
          displayName: "Browser",
          serverVersion: "1.0.0",
          oidc: {
            issuer: "https://id.test/oidc",
            resource: "https://api.test",
            clientId: "web-client",
            organizationId: "tenant-b",
            accessToken: "oidc-access",
          },
        },
        fetcher
      )
    ).rejects.toThrow("OIDC organization does not match pairing tenant")
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
})

describe("devicePlatformLabel (ADR-0127)", () => {
  const g = globalThis as { window?: unknown }
  afterEach(() => {
    delete g.window
  })

  it("is unknown without a window (node / headless)", () => {
    expect(devicePlatformLabel()).toBe("unknown")
  })

  it("reports the Capacitor native platform, web for a browser, desktop for the Tauri app", () => {
    g.window = {}
    expect(devicePlatformLabel()).toBe("web")
    g.window = { Capacitor: { getPlatform: () => "ios" } }
    expect(devicePlatformLabel()).toBe("ios")
    g.window = { Capacitor: { getPlatform: () => "android" } }
    expect(devicePlatformLabel()).toBe("android")
    g.window = { Capacitor: { getPlatform: () => "web" } }
    expect(devicePlatformLabel()).toBe("web")
    // ADR-0224 A4: a host listing the desktops that manage it used to show
    // them as an unknown platform.
    g.window = { __TAURI_INTERNALS__: {} }
    expect(devicePlatformLabel()).toBe("desktop")
  })
})

describe("signaling transport in the auth config", () => {
  const fetcherFor = (url: unknown) =>
    jest.fn().mockResolvedValue(
      Response.json({
        deploymentMode: "single-user",
        hostId: "host-1",
        tenantId: "tenant-a",
        signaling: { url, iceServers: [] },
      })
    ) as unknown as AuthFetcher

  it.each([
    "wss://host.test/signaling",
    // The plaintext loopback plane is the only address a browser tab can reach
    // the Host on. Once the Host started naming it honestly, a `^wss://` rule
    // turned the whole config into "malformed" and killed pairing outright.
    "ws://127.0.0.1:27891/signaling",
    "ws://localhost:27891/signaling",
    "ws://[::1]:27891/signaling",
  ])("accepts %s", async (url) => {
    await expect(
      fetchCompanionAuthConfig("http://127.0.0.1:27891", undefined, fetcherFor(url))
    ).resolves.toMatchObject({ signaling: { url } })
  })

  it.each([
    // The rendezvous carries the room descriptor; cleartext across a shared
    // network stays refused, loopback exemption or not.
    "ws://192.168.1.42:27891/signaling",
    "ws://signaling.example.com/signaling",
    // Not a WebSocket scheme at all.
    "https://host.test/signaling",
    "not a url",
    "",
  ])("refuses %s", async (url) => {
    await expect(
      fetchCompanionAuthConfig("http://127.0.0.1:27891", undefined, fetcherFor(url))
    ).rejects.toThrow(/malformed/)
  })

  it("still refuses a config whose signaling block is not an object", async () => {
    await expect(
      fetchCompanionAuthConfig("http://127.0.0.1:27891", undefined, fetcherFor(undefined))
    ).rejects.toThrow(/malformed/)
  })
})

// The desktop reads its own server's config in-process and checks it with the
// same rules a fetched one gets.
describe("parseCompanionAuthConfig", () => {
  const valid = {
    deploymentMode: "single-user",
    hostId: "host-1",
    signaling: { url: "wss://host.test/signaling", iceServers: [] },
  }

  it("accepts a well-formed config as is", () => {
    expect(parseCompanionAuthConfig(valid)).toBe(valid)
  })

  it.each([
    ["null", null],
    ["a string", "single-user"],
    ["an unknown mode", { ...valid, deploymentMode: "solo" }],
    ["a missing host id", { ...valid, hostId: undefined }],
    ["no signaling block", { ...valid, signaling: undefined }],
  ])("refuses %s", (_label, body) => {
    expect(() => parseCompanionAuthConfig(body)).toThrow(/malformed/)
  })
})

describe("auth config version 2 (additive discovery)", () => {
  it("reads social providers defensively and keeps operator order", () => {
    const providers = authConfigSocialProviders({
      oidc: {
        issuer: "i",
        audience: "a",
        webClientId: "w",
        scopes: [],
        socialProviders: [
          { provider: " GitHub ", directSignIn: "social:github" },
          { provider: "feishu", directSignIn: "social:feishu" },
          { provider: "github", directSignIn: "social:github" },
          { provider: "bad", directSignIn: "javascript:alert(1)" } as never,
          { provider: 7, directSignIn: "social:x" } as never,
          null as never,
        ],
      },
    })
    expect(providers).toEqual([
      { provider: "github", directSignIn: "social:github" },
      { provider: "feishu", directSignIn: "social:feishu" },
    ])
    expect(authConfigSocialProviders({ oidc: undefined })).toEqual([])
    expect(
      authConfigSocialProviders({
        oidc: { issuer: "i", audience: "a", webClientId: "w", scopes: [] },
      })
    ).toEqual([])
  })

  it("normalises the collaboration service url and refuses anything but http(s)", () => {
    expect(
      authConfigCollaborationServiceUrl({
        collaboration: {
          serviceUrl: "https://collab.example.com/",
          registrationPolicy: "bootstrap-then-invite",
        },
      })
    ).toBe("https://collab.example.com")
    expect(authConfigCollaborationServiceUrl({})).toBeNull()
    expect(
      authConfigCollaborationServiceUrl({
        collaboration: { serviceUrl: "ftp://x", registrationPolicy: "bootstrap-then-invite" },
      })
    ).toBeNull()
    expect(
      authConfigCollaborationServiceUrl({
        collaboration: { serviceUrl: "   ", registrationPolicy: "bootstrap-then-invite" },
      })
    ).toBeNull()
  })

  it("reads the web origin as an origin and nothing more", () => {
    const named = (webOrigin: string) =>
      authConfigWebOrigin({
        collaboration: {
          serviceUrl: "https://c",
          registrationPolicy: "bootstrap-then-invite",
          webOrigin,
        },
      })
    expect(named("https://App.example.com/")).toBe("https://app.example.com")
    expect(named("http://localhost:3000")).toBe("http://localhost:3000")
    for (const bad of [
      "app.example.com",
      "https://app.example.com/invite",
      "https://a?x=1",
      "ftp://a",
      " ",
    ]) {
      expect(named(bad)).toBeNull()
    }
    expect(authConfigWebOrigin({})).toBeNull()
  })

  it("still accepts a version-1 config with none of the new fields", async () => {
    const fetcher = jest.fn(async () =>
      Response.json({
        deploymentMode: "multi-tenant",
        hostId: "host-a",
        oidc: { issuer: "i", audience: "a", webClientId: "w", scopes: ["openid"] },
        signaling: { url: "wss://host.test/signaling", iceServers: [] },
      })
    )
    const config = await fetchCompanionAuthConfig("https://host.test", undefined, fetcher as never)
    expect(config.configVersion).toBeUndefined()
    expect(authConfigSocialProviders(config)).toEqual([])
    expect(authConfigCollaborationServiceUrl(config)).toBeNull()
    // Every deployment before version 4 is Logto.
    expect(authConfigIssuerKind(config)).toBe("logto")
  })
})

describe("auth config version 5 (host name)", () => {
  it("keeps one short printable line of what the Host calls itself", () => {
    expect(reportedHostName("Studio Mac")).toBe("Studio Mac")
    expect(reportedHostName(" Max's\u0007\nStudio\t ")).toBe("Max's Studio")
    expect(reportedHostName("名".repeat(80))).toBe("名".repeat(64))
    for (const absent of [undefined, null, 42, "", " \n\u0000 "]) {
      expect(reportedHostName(absent)).toBeUndefined()
    }
  })
})

describe("isMultiTenantAuthConfig (ADR-0253 D10)", () => {
  const base = {
    hostId: "h",
    signaling: { url: "wss://s", iceServers: [] },
  }
  const oidc = { issuer: "i", audience: "a", webClientId: "w", scopes: [] }

  it("d10 is true only for a multi-tenant deployment with an issuer", () => {
    expect(isMultiTenantAuthConfig({ ...base, deploymentMode: "multi-tenant", oidc })).toBe(true)
    expect(isMultiTenantAuthConfig({ ...base, deploymentMode: "multi-tenant" })).toBe(false)
    expect(isMultiTenantAuthConfig({ ...base, deploymentMode: "single-user", oidc })).toBe(false)
  })
})

describe("auth config version 4 (issuer kind)", () => {
  const oidc = { issuer: "i", audience: "a", webClientId: "w", scopes: [] }

  it("reads a generic OIDC issuer and defaults everything else to Logto", () => {
    expect(authConfigIssuerKind({ oidc: { ...oidc, issuerKind: "oidc" } })).toBe("oidc")
    expect(authConfigIssuerKind({ oidc: { ...oidc, issuerKind: "logto" } })).toBe("logto")
    expect(authConfigIssuerKind({ oidc })).toBe("logto")
    expect(authConfigIssuerKind({ oidc: undefined })).toBe("logto")
    // A proxy or mock with an unknown value keeps Logto's parameters flowing.
    expect(authConfigIssuerKind({ oidc: { ...oidc, issuerKind: "OIDC" as never } })).toBe("logto")
    expect(authConfigIssuerKind({ oidc: { ...oidc, issuerKind: 4 as never } })).toBe("logto")
  })
})

describe("auth config execution availability", () => {
  const config = {
    deploymentMode: "single-user",
    hostId: "host",
    signaling: { url: "wss://signal.example", iceServers: [] },
  }

  it("accepts old Hosts and both execution states additively", () => {
    expect(parseCompanionAuthConfig(config).execution).toBeUndefined()
    for (const execution of ["available", "unavailable"] as const) {
      expect(parseCompanionAuthConfig({ ...config, execution }).execution).toBe(execution)
    }
  })

  it("refuses malformed execution states", () => {
    for (const execution of [null, false, "enabled", "unknown"]) {
      expect(() => parseCompanionAuthConfig({ ...config, execution })).toThrow("malformed")
    }
  })
})

describe("single-flight refresh, cached DPoP key import, and tunnelBaseUrl passthrough", () => {
  it("coalesces concurrent refreshes, caches imported JWK keys, and forwards tunnelBaseUrl", async () => {
    clearCompanionAccessTokens()
    const kp = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair
    const jwk = await crypto.subtle.exportKey("jwk", kp.privateKey)
    const fakeJwt = [
      Buffer.from(JSON.stringify({ alg: "ES256" })).toString("base64url"),
      Buffer.from(
        JSON.stringify({ jti: "jti-single-flight", exp: Math.floor(Date.now() / 1000) + 3600 })
      ).toString("base64url"),
      "sig",
    ].join(".")
    const seenTunnelUrls: Array<string | undefined> = []
    let challengeCalls = 0
    let tokenCalls = 0
    const fetcher = jest.fn(async (url: string, init: { tunnelBaseUrl?: string }) => {
      seenTunnelUrls.push(init.tunnelBaseUrl)
      await new Promise((r) => setTimeout(r, 10))
      if (url.endsWith("/api/auth/device/challenge")) {
        challengeCalls++
        return new Response(
          JSON.stringify({ challengeId: "c1", nonce: "n1", expiresAt: Date.now() + 60_000 }),
          { status: 200 }
        )
      }
      if (url.endsWith("/api/auth/token")) {
        tokenCalls++
        return new Response(JSON.stringify({ accessToken: fakeJwt, expiresIn: 3600 }), {
          status: 200,
        })
      }
      throw new Error(`unexpected ${url}`)
    })
    const cfg = {
      baseUrl: "https://custom.tunnel.example",
      tunnelBaseUrl: "https://custom.tunnel.example",
      deviceId: "dev-sf-1",
      devicePrivateKeyJwk: jwk,
      deviceKeyThumbprint: "thumb",
      tenantId: "local_acct_a",
      serverVersion: "1.0.0",
      serverFingerprint: "sha256:00",
    }

    const importSpy = jest.spyOn(crypto.subtle, "importKey")
    try {
      await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          companionAuthorizationHeaders(cfg, "POST", `/api/_rpc/c_${i}`, fetcher as never)
        )
      )
      expect(challengeCalls).toBe(1)
      expect(tokenCalls).toBe(1)
      expect(seenTunnelUrls).toEqual([
        "https://custom.tunnel.example",
        "https://custom.tunnel.example",
      ])
      // All 10 concurrent + subsequent DPoP proofs reuse a single cached CryptoKey import.
      expect(importSpy).toHaveBeenCalledTimes(1)
    } finally {
      importSpy.mockRestore()
      clearCompanionAccessTokens()
    }
  })
})

describe("a Host that restarted refuses the tokens it issued before", () => {
  let privateKeyJwk: JsonWebKey
  beforeAll(async () => {
    const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair
    privateKeyJwk = await crypto.subtle.exportKey("jwk", pair.privateKey)
  })
  beforeEach(() => clearCompanionAccessTokens())
  afterAll(() => clearCompanionAccessTokens())

  const problem = (status: number, code: string) =>
    new Response(JSON.stringify({ status, code, detail: code }), { status })

  /** A Host whose access tokens are only good for the process that issued them. */
  function host() {
    const state = { boot: 1, issued: 0, revoked: false, served: [] as string[] }
    const fetcher = jest.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith("/api/auth/device/challenge")) {
        return Response.json({ challengeId: "c", nonce: "n", expiresAt: Date.now() + 60_000 })
      }
      if (url.endsWith("/api/auth/token")) {
        if (state.revoked) return problem(401, "device_revoked")
        const accessToken = unsignedToken({
          jti: `${state.boot}.${++state.issued}`,
          exp: Math.floor(Date.now() / 1_000) + 300,
        })
        return Response.json({ accessToken, expiresIn: 300 })
      }
      const bearer = new Headers(init.headers).get("Authorization") ?? ""
      const claims = JSON.parse(Buffer.from(bearer.split(".")[1]!, "base64url").toString())
      if (state.revoked) return problem(401, "device_revoked")
      if (!claims.jti.startsWith(`${state.boot}.`)) return problem(401, "invalid_access_token")
      state.served.push(url)
      return Response.json({ ticket: `ticket-${state.served.length}`, expiresIn: 60 })
    })
    return { state, fetcher: fetcher as jest.Mock & AuthFetcher }
  }
  const config = () => ({
    baseUrl: "https://host.test",
    deviceId: "device-a",
    devicePrivateKeyJwk: privateKeyJwk,
    deviceKeyThumbprint: "thumb",
    serverVersion: "1.0.0",
    serverFingerprint: "pin",
  })

  it("issues the socket ticket with a new token, not the cached one", async () => {
    const { state, fetcher } = host()
    await expect(issueSocketTicket(config(), "events", fetcher)).resolves.toMatchObject({
      ticket: "ticket-1",
    })
    state.boot = 2
    await expect(issueSocketTicket(config(), "events", fetcher)).resolves.toMatchObject({
      ticket: "ticket-2",
    })
    expect(state.issued).toBe(2)
  })

  it("renews once for every request refused at the same time", async () => {
    const { state, fetcher } = host()
    await issueSocketTicket(config(), "events", fetcher)
    state.boot = 2
    await Promise.all(
      (["events", "terminal", "acp", "worker"] as const).map((channel) =>
        issueSocketTicket(config(), channel, fetcher)
      )
    )
    expect(state.issued).toBe(2)
  })

  it("keeps a newer token when an older refusal arrives late", async () => {
    const { state, fetcher } = host()
    const old = await companionAuthorizationHeaders(config(), "GET", "/x", fetcher)
    state.boot = 2
    invalidateCompanionAccessToken("device-a", old.Authorization)
    const renewed = await companionAuthorizationHeaders(config(), "GET", "/x", fetcher)
    invalidateCompanionAccessToken("device-a", old.Authorization)
    const next = await companionAuthorizationHeaders(config(), "GET", "/x", fetcher)
    expect(next.Authorization).toBe(renewed.Authorization)
    expect(state.issued).toBe(2)
  })

  it("answers a second refusal as it is, and never asks a third time", async () => {
    const { fetcher } = host()
    const send = jest.fn(async () => problem(401, "invalid_dpop"))
    const response = await sendWithCompanionAuthorization(
      config(),
      "GET",
      "/x",
      send,
      (...request) => companionAuthorizationHeaders(...request, fetcher)
    )
    expect(response.status).toBe(401)
    expect(send).toHaveBeenCalledTimes(2)
  })

  it("keeps the Host's reason when it will not issue this device a token either", async () => {
    const { state, fetcher } = host()
    await issueSocketTicket(config(), "events", fetcher)
    state.revoked = true
    await expect(issueSocketTicket(config(), "events", fetcher)).rejects.toMatchObject({
      code: "device_revoked",
      status: 401,
      retryable: false,
    })
  })

  it("reports a renewal that could not reach the Host, which is worth another try", async () => {
    const { fetcher } = host()
    await companionAuthorizationHeaders(config(), "GET", "/x", fetcher)
    const failure = new TypeError("Load failed")
    await expect(
      sendWithCompanionAuthorization(
        config(),
        "GET",
        "/x",
        async () => problem(401, "invalid_access_token"),
        (...request) =>
          companionAuthorizationHeaders(...request, async () => {
            throw failure
          })
      )
    ).rejects.toBe(failure)
  })

  it("does not sign again for a service token, which renewing cannot change", async () => {
    const send = jest.fn(async () => problem(401, "unauthorized"))
    await sendWithCompanionAuthorization(
      { ...config(), devicePrivateKeyJwk: undefined, serviceToken: "service" },
      "GET",
      "/x",
      send
    )
    expect(send).toHaveBeenCalledTimes(1)
  })
})
