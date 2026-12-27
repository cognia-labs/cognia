import type { AcpElicitationValue } from "@cognia/agent-contracts/external-agent"
import { normalizeAcpElicitationRequest, validateAcpElicitationResponse } from "./elicitation"

describe("ACP elicitation validation", () => {
  it("normalizes native Kimi multi-select anyOf items and validates selections", () => {
    const result = normalizeAcpElicitationRequest("kimi-question", {
      mode: "form",
      sessionId: "kimi-session",
      message: "Choose features",
      requestedSchema: {
        type: "object",
        properties: {
          q0: {
            type: "array",
            minItems: 1,
            items: {
              anyOf: [
                { const: "tests", title: "Tests" },
                { const: "docs", title: "Documentation" },
              ],
            },
          },
        },
        required: ["q0"],
      },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("Native multi-select schema was rejected")
    expect(result.request.requestedSchema?.properties.q0.items).toMatchObject({
      type: "string",
      oneOf: [
        { const: "tests", title: "Tests" },
        { const: "docs", title: "Documentation" },
      ],
    })
    expect(
      validateAcpElicitationResponse(result.request, {
        requestId: "kimi-question",
        action: "accept",
        content: { q0: ["tests", "docs"] },
      }).content
    ).toEqual({ q0: ["tests", "docs"] })
    for (const selected of [[], ["invalid"]]) {
      expect(() =>
        validateAcpElicitationResponse(result.request, {
          requestId: "kimi-question",
          action: "accept",
          content: { q0: selected },
        })
      ).toThrow()
    }
  })

  it.each([
    { anyOf: [{ const: 7 }] },
    { type: "string", oneOf: [{ title: "missing value" }] },
    { anyOf: [{ type: "object" }] },
  ])("rejects malformed native multi-select items %j", (items) => {
    expect(
      normalizeAcpElicitationRequest("kimi-question", {
        mode: "form",
        sessionId: "kimi-session",
        message: "Pick",
        requestedSchema: { properties: { q0: { type: "array", items } } },
      })
    ).toMatchObject({ ok: false, reason: "invalid_schema" })
  })

  it("accepts a restricted flat form schema and preserves metadata", () => {
    const result = normalizeAcpElicitationRequest("rpc-1", {
      mode: "form",
      sessionId: "session-1",
      message: "Choose settings",
      requestedSchema: {
        type: "object",
        properties: {
          model: { type: "string", oneOf: [{ const: "fast", title: "Fast" }] },
          trace: { type: "boolean", title: "Trace" },
        },
        required: ["model"],
      },
      _meta: { vendor: { opaque: true } },
    })

    expect(result).toMatchObject({
      ok: true,
      request: {
        id: "rpc-1",
        mode: "form",
        sessionId: "session-1",
        _meta: { vendor: { opaque: true } },
      },
    })
  })

  it.each([
    ["nested object", { type: "object" }],
    ["password format", { type: "string", format: "password" }],
    ["write-only field", { type: "string", writeOnly: true }],
  ])("rejects %s form fields", (_label, property) => {
    const result = normalizeAcpElicitationRequest("rpc-2", {
      mode: "form",
      sessionId: "session-1",
      message: "Unsafe",
      requestedSchema: {
        type: "object",
        properties: { credential: property },
      },
    })

    expect(result.ok).toBe(false)
  })

  it("rejects secret-like fields even when disguised as plain strings", () => {
    const result = normalizeAcpElicitationRequest("rpc-secret", {
      mode: "form",
      sessionId: "session-1",
      message: "Credentials",
      requestedSchema: {
        type: "object",
        properties: { apiToken: { type: "string" } },
      },
    })

    expect(result.ok).toBe(false)
  })

  it("accepts only https URLs and exposes punycode warnings without fetching", () => {
    expect(
      normalizeAcpElicitationRequest("rpc-3", {
        mode: "url",
        requestId: 7,
        message: "Sign in",
        elicitationId: "auth-1",
        url: "https://xn--pple-43d.example/login",
      })
    ).toMatchObject({
      ok: true,
      request: { origin: "https://xn--pple-43d.example", hasPunycodeWarning: true },
    })

    expect(
      normalizeAcpElicitationRequest("rpc-4", {
        mode: "url",
        requestId: 7,
        message: "Sign in",
        elicitationId: "auth-2",
        url: "http://example.com/login",
      })
    ).toMatchObject({ ok: false })
  })

  it("does not treat future modes as known behavior", () => {
    expect(
      normalizeAcpElicitationRequest("rpc-5", {
        mode: "future_mode",
        sessionId: "session-1",
        message: "Future",
        payload: { opaque: true },
      })
    ).toMatchObject({ ok: false, reason: "unsupported_mode" })
  })

  it("validates accepted content against the requested primitive types", () => {
    const normalized = normalizeAcpElicitationRequest("rpc-6", {
      mode: "form",
      sessionId: "session-1",
      message: "Settings",
      requestedSchema: {
        type: "object",
        properties: { enabled: { type: "boolean" } },
        required: ["enabled"],
      },
    })
    if (!normalized.ok) throw new Error("expected valid request")

    expect(
      validateAcpElicitationResponse(normalized.request, {
        requestId: "rpc-6",
        action: "accept",
        content: { enabled: true },
      })
    ).toEqual({ action: "accept", content: { enabled: true } })
    expect(() =>
      validateAcpElicitationResponse(normalized.request, {
        requestId: "rpc-6",
        action: "accept",
        content: { enabled: "yes" },
      })
    ).toThrow("enabled")
  })

  it("infers form mode from an MCP-dialect request without a mode field", () => {
    const result = normalizeAcpElicitationRequest("rpc-7", {
      sessionId: "session-1",
      message: "Pick one",
      requestedSchema: {
        type: "object",
        properties: { choice: { type: "string", enum: ["a", "b"] } },
      },
    })

    expect(result).toMatchObject({
      ok: true,
      request: { mode: "form", sessionId: "session-1" },
    })
  })

  it("accepts a schema-less form as a message-only confirmation", () => {
    const result = normalizeAcpElicitationRequest("rpc-8", {
      mode: "form",
      sessionId: "session-1",
      message: "Proceed?",
      requestedSchema: { type: "object" },
    })

    expect(result).toMatchObject({
      ok: true,
      request: { mode: "form", requestedSchema: { properties: {} } },
    })
  })

  it("infers a string select from enum without an explicit type", () => {
    const result = normalizeAcpElicitationRequest("rpc-9", {
      mode: "form",
      sessionId: "session-1",
      message: "Which?",
      requestedSchema: {
        properties: { pick: { enum: ["one", "two"] } },
      },
    })

    expect(result).toMatchObject({
      ok: true,
      request: { requestedSchema: { properties: { pick: { type: "string" } } } },
    })
  })

  it("prefers the session scope when an agent sends both", () => {
    const result = normalizeAcpElicitationRequest("rpc-10", {
      mode: "form",
      sessionId: "session-1",
      requestId: "req-9",
      message: "Scoped",
      requestedSchema: { properties: {} },
    })

    expect(result).toMatchObject({
      ok: true,
      request: { sessionId: "session-1", requestId: "req-9" },
    })
  })

  it("checks string bounds in Unicode code points and keeps the original input", () => {
    const normalized = normalizeAcpElicitationRequest("rpc-length", {
      mode: "form",
      sessionId: "session-1",
      message: "Enter two characters",
      requestedSchema: {
        properties: { text: { type: "string", minLength: 2, maxLength: 2 } },
      },
    })
    if (!normalized.ok) throw new Error(normalized.reason)
    const accept = (text: string) =>
      validateAcpElicitationResponse(normalized.request, {
        requestId: "rpc-length",
        action: "accept",
        content: { text },
      })

    expect(() => accept("😀")).toThrow("Elicitation field too short: text")
    expect(accept("😀好").content).toEqual({ text: "😀好" })
    expect(accept("e\u0301").content).toEqual({ text: "e\u0301" })
    expect(() => accept("😀好!")).toThrow("Elicitation field too long: text")
  })

  it("enforces string length, format, pattern, and numeric bounds", () => {
    const normalized = normalizeAcpElicitationRequest("rpc-constraints", {
      mode: "form",
      sessionId: "session-1",
      message: "Provide constraints",
      requestedSchema: {
        type: "object",
        properties: {
          slug: { type: "string", minLength: 3, maxLength: 8, pattern: "^[a-z]+$" },
          email: { type: "string", format: "email" },
          day: { type: "string", format: "date" },
          retries: { type: "integer", minimum: 1, maximum: 5 },
        },
        required: ["slug", "email", "retries"],
      },
    })
    if (!normalized.ok) throw new Error(normalized.reason)

    expect(
      validateAcpElicitationResponse(normalized.request, {
        requestId: "rpc-constraints",
        action: "accept",
        content: { slug: "alpha", email: "a@b.com", day: "2026-02-28", retries: 3 },
      }).content
    ).toEqual({ slug: "alpha", email: "a@b.com", day: "2026-02-28", retries: 3 })

    const invalidResponses: Record<string, AcpElicitationValue>[] = [
      { slug: "ab", email: "a@b.com", retries: 3 },
      { slug: "abcdefghi", email: "a@b.com", retries: 3 },
      { slug: "BAD_1", email: "a@b.com", retries: 3 },
      { slug: "alpha", email: "not-an-email", retries: 3 },
      { slug: "alpha", email: "a@b.com", day: "2026-02-31", retries: 3 },
      { slug: "alpha", email: "a@b.com", retries: 0 },
      { slug: "alpha", email: "a@b.com", retries: 6 },
    ]
    for (const bad of invalidResponses) {
      expect(() =>
        validateAcpElicitationResponse(normalized.request, {
          requestId: "rpc-constraints",
          action: "accept",
          content: bad,
        })
      ).toThrow()
    }
  })

  it("drops required names the schema never declares", () => {
    const result = normalizeAcpElicitationRequest("rpc-11", {
      mode: "form",
      sessionId: "session-1",
      message: "Fields",
      requestedSchema: {
        properties: { a: { type: "string" } },
        required: ["a", "ghost"],
      },
    })

    if (!result.ok) throw new Error("expected valid request")
    expect(result.request.requestedSchema?.required).toEqual(["a"])
  })
})

it("does not inherit schema fields from Object", () => {
  const result = normalizeAcpElicitationRequest("r", {
    mode: "form",
    sessionId: "s",
    message: "test",
    requestedSchema: { type: "object", properties: {}, required: ["toString"] },
  })
  if (!result.ok) throw new Error(result.reason)
  expect(result.request.requestedSchema?.required).toEqual([])
  expect(() =>
    validateAcpElicitationResponse(result.request, {
      action: "accept",
      requestId: "r",
      content: { toString: ["x"] },
    })
  ).toThrow()
})
