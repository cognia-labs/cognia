import type { ObservabilityEventV1 } from "./observability-event"
import {
  CLIENT_PRIVACY_MANIFEST_V1,
  applyObservabilityPrivacy,
  createLocalDebugCaptureSession,
  scanHighConfidenceCredentials,
} from "./privacy-manifest"

const event: ObservabilityEventV1 = {
  schemaVersion: 1,
  eventId: "evt-1",
  occurredAt: "2026-08-01T11:00:00.000Z",
  kind: "log",
  severity: "error",
  name: "provider.failed",
  code: "provider.request.failed",
  scope: {
    tenantId: "tenant-1",
    installationId: "install-1",
    runtime: "browser",
    processId: "renderer-1",
    module: "provider",
    buildId: "build-1",
    appVersion: "0.1.0",
  },
  correlation: {},
  privacy: {
    redactionVersion: "old",
    capturePolicy: "metadata-only",
    contentCaptured: false,
    removedFields: [],
  },
  delivery: { spoolSequence: 1, flushWatermark: 0 },
  payload: {
    message: "Request for ada@example.com failed with Bearer abcdefghijklmnopqrstuvwxyz",
    data: {
      prompt: "Explain private roadmap",
      toolInput: { path: "/Users/ada/private.txt" },
      model: "gpt-test",
      authorization: "Bearer should-never-survive",
      email: "ada@example.com",
    },
  },
}

describe("client privacy manifest", () => {
  it("removes content fields and redacts PII before persistence", () => {
    const sanitized = applyObservabilityPrivacy(event)

    expect(sanitized).not.toBe(event)
    expect(sanitized.payload.message).toBe("Request for [REDACTED_EMAIL] failed with [REDACTED]")
    expect(sanitized.payload.data).toEqual({
      model: "gpt-test",
      authorization: "[REDACTED]",
      email: "[REDACTED_EMAIL]",
    })
    expect(sanitized.privacy).toEqual({
      redactionVersion: CLIENT_PRIVACY_MANIFEST_V1.version,
      capturePolicy: "metadata-only",
      contentCaptured: false,
      removedFields: ["payload.data.prompt", "payload.data.toolInput"],
    })
  })

  it("allows redacted content only for an unexpired local debug session", () => {
    const session = createLocalDebugCaptureSession(new Date("2026-08-01T11:00:00.000Z"))
    const active = applyObservabilityPrivacy(event, {
      debugSession: session,
      now: new Date("2026-08-01T11:20:00.000Z"),
    })
    const expired = applyObservabilityPrivacy(event, {
      debugSession: session,
      now: new Date("2026-08-01T11:31:00.000Z"),
    })

    expect(active.payload.data).toMatchObject({
      prompt: "Explain private roadmap",
      toolInput: { path: "[REDACTED_PATH]" },
    })
    expect(active.privacy.capturePolicy).toBe("debug-session")
    expect(active.privacy.contentCaptured).toBe(true)
    expect(session.remoteAllowed).toBe(false)
    expect(expired.payload.data).not.toHaveProperty("prompt")
    expect(expired.privacy.capturePolicy).toBe("metadata-only")
  })

  it("detects credentials without returning their source values", () => {
    const result = scanHighConfidenceCredentials(
      "header sk-1234567890abcdefghijklmnop and -----BEGIN PRIVATE KEY-----"
    )

    expect(result.reject).toBe(true)
    expect(result.findings.map((finding) => finding.kind)).toEqual([
      "private-key",
      "provider-secret",
    ])
    expect(JSON.stringify(result)).not.toContain("1234567890abcdefghijklmnop")
  })

  it("redacts high-confidence credentials, honors custom replacement, handles compound secret keys, and breaks cycles", () => {
    const cyclic: Record<string, unknown> = {
      openaiApiKey: "secret-key",
      xApiKey: "secret-x",
      maxTokens: 4096,
      includeApiKey: false,
      note: "leaked sk-abcdefghijklmnopqrstuvwxyz0123 and AKIAIOSFODNN7EXAMPLE",
    }
    cyclic.self = cyclic

    const sanitized = applyObservabilityPrivacy(
      {
        ...event,
        payload: {
          message:
            "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk",
          data: cyclic,
        },
      },
      {
        manifest: {
          ...CLIENT_PRIVACY_MANIFEST_V1,
          replacement: "[CUSTOM_MASK]",
        },
      }
    )

    expect(sanitized.payload.message).toBe("jwt [CUSTOM_MASK]")
    expect(sanitized.payload.data).toEqual({
      openaiApiKey: "[CUSTOM_MASK]",
      xApiKey: "[CUSTOM_MASK]",
      maxTokens: 4096,
      includeApiKey: false,
      note: "leaked [CUSTOM_MASK] and [CUSTOM_MASK]",
      self: "[CUSTOM_MASK]",
    })
  })

  it("redacts userToken/userPassword/hashedPassword/issuerToken and preserves non-cyclic shared objects", () => {
    const shared = { ok: true }
    const sanitized = applyObservabilityPrivacy({
      ...event,
      payload: {
        message: "ok",
        data: {
          userToken: "u-tok",
          userPassword: "u-pw",
          hashedPassword: "h-pw",
          issuerToken: "i-tok",
          a: shared,
          b: shared,
        },
      },
    })
    expect(sanitized.payload.data).toEqual({
      userToken: "[REDACTED]",
      userPassword: "[REDACTED]",
      hashedPassword: "[REDACTED]",
      issuerToken: "[REDACTED]",
      a: { ok: true },
      b: { ok: true },
    })
  })

  it("redacts Basic auth, URL query secrets, embedded credentials, key assignments, and deep payloads", () => {
    let deep: Record<string, unknown> = { password: "hidden" }
    for (let i = 0; i < 18; i++) {
      deep = { child: deep }
    }
    const sanitized = applyObservabilityPrivacy({
      ...event,
      payload: {
        message:
          "Basic dXNlcjpwYXNz https://alice:hunter2@api.example.com/v1?key=AIzaSecret123&sig=abc123&ok=1 api_key=supersecretvalue",
        data: {
          usePassword: "pw",
          allowAuthorization: "auth",
          passwordSource: "pw-src",
          cookieName: "sid",
          tokenCount: 42,
          hasToken: true,
          deep,
        },
      },
    })

    expect(sanitized.payload.message).toBe(
      "[REDACTED] https://[REDACTED]@api.example.com/v1?key=[REDACTED]&sig=[REDACTED]&ok=1 [REDACTED]"
    )
    expect(sanitized.payload.data).toMatchObject({
      usePassword: "[REDACTED]",
      allowAuthorization: "[REDACTED]",
      passwordSource: "[REDACTED]",
      cookieName: "[REDACTED]",
      tokenCount: 42,
      hasToken: true,
    })
    let cursor: unknown = (sanitized.payload.data as Record<string, unknown>).deep
    let steps = 0
    while (cursor && typeof cursor === "object" && "child" in cursor) {
      cursor = (cursor as Record<string, unknown>).child
      steps += 1
    }
    expect(steps).toBeLessThanOrEqual(16)
    expect(cursor).toBe("[REDACTED]")
  })

  it("redacts bearer/pwd keys, ?client_secret=, quoted/short/punctuation passwords, and underscore assignments", () => {
    const sanitized = applyObservabilityPrivacy({
      ...event,
      payload: {
        message:
          'https://api.example.com/oauth?client_secret=oauth_sec_12345 db_password=hunter2 password="supersecretvalue" password=p@ssw0rd!123',
        data: {
          bearer: "b-1",
          authBearer: "b-2",
          useBearer: "b-3",
          pwd: "p-1",
          dbPwd: "p-2",
          cwd: "/safe/dir",
        },
      },
    })
    expect(sanitized.payload.message).not.toContain("oauth_sec_12345")
    expect(sanitized.payload.message).not.toContain("hunter2")
    expect(sanitized.payload.message).not.toContain("supersecretvalue")
    expect(sanitized.payload.message).not.toContain("p@ssw0rd!123")
    expect(sanitized.payload.data).toMatchObject({
      bearer: "[REDACTED]",
      authBearer: "[REDACTED]",
      useBearer: "[REDACTED]",
      pwd: "[REDACTED]",
      dbPwd: "[REDACTED]",
      cwd: "/safe/dir",
    })
  })
})
