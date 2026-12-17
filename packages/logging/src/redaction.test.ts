/**
 * @jest-environment node
 */

import { redactLogText, redactLogValue, redactStructuredLogEntry } from "./redaction"
import { DEFAULT_UNIFIED_CONFIG } from "./types"
import type { LoggerRedactionConfig, StructuredLogEntry } from "./types"

const REDACTION = DEFAULT_UNIFIED_CONFIG.redaction
const REPLACEMENT = REDACTION.replacement

function makeEntry(overrides: Partial<StructuredLogEntry> = {}): StructuredLogEntry {
  return {
    id: "log-1",
    timestamp: "2026-04-29T00:00:00.000Z",
    level: "info",
    message: "hello",
    module: "test",
    runtime: "browser",
    origin: "frontend",
    ...overrides,
  }
}

describe("redactStructuredLogEntry", () => {
  it("returns the entry unchanged when redaction is disabled", () => {
    const entry = makeEntry({ data: { password: "secret123" } })
    const out = redactStructuredLogEntry(entry, { ...REDACTION, enabled: false })
    expect(out).toBe(entry)
    expect(out.data).toEqual({ password: "secret123" })
  })

  it("redacts values whose key matches a configured key", () => {
    const out = redactStructuredLogEntry(
      makeEntry({ data: { password: "secret123", username: "alice" } }),
      REDACTION
    )
    expect(out.data).toEqual({ password: REPLACEMENT, username: "alice" })
  })

  it("redacts keys regardless of separators or casing", () => {
    const out = redactStructuredLogEntry(
      makeEntry({
        data: {
          API_KEY: "ak_live_xyz",
          "Access-Token": "abc",
          PRIVATE_KEY: "rsa…",
          username: "alice",
        },
      }),
      REDACTION
    )
    expect(out.data).toEqual({
      API_KEY: REPLACEMENT,
      "Access-Token": REPLACEMENT,
      PRIVATE_KEY: REPLACEMENT,
      username: "alice",
    })
  })

  it("matches keys via substring inclusion", () => {
    const out = redactStructuredLogEntry(
      makeEntry({ data: { user_password_hash: "x" } }),
      REDACTION
    )
    expect(out.data).toEqual({ user_password_hash: REPLACEMENT })
  })

  it("redacts text matching configured regex patterns inside message + stack", () => {
    const config: LoggerRedactionConfig = {
      ...REDACTION,
      redactPatterns: ["sk-[A-Za-z0-9]{6,}"],
    }
    const out = redactStructuredLogEntry(
      makeEntry({
        message: "calling api with sk-abcdef123456",
        stack: "Error: see token sk-abcdef123456",
      }),
      config
    )
    expect(out.message).toBe(`calling api with ${REPLACEMENT}`)
    expect(out.stack).toBe(`Error: see token ${REPLACEMENT}`)
  })

  it("redacts entry.source.file when path/secret patterns match", () => {
    const config: LoggerRedactionConfig = {
      ...REDACTION,
      redactPatterns: [...REDACTION.redactPatterns, "(?:/Users|/home)(?:/[^\\s\"']+)+"],
    }
    const out = redactStructuredLogEntry(
      makeEntry({
        source: { file: "/Users/alice/cognia/app.ts", line: 42 },
      }),
      config
    )
    expect(out.source).toEqual({ file: REPLACEMENT, line: 42 })
  })

  it("reuses compiled regex instances when the same config is redacted repeatedly", () => {
    const config: LoggerRedactionConfig = {
      ...REDACTION,
      redactPatterns: ["sk-[A-Za-z0-9]{6,}"],
    }
    const replaceSpy = jest.spyOn(String.prototype, "replace")

    try {
      redactStructuredLogEntry(makeEntry({ message: "calling api with sk-abcdef123456" }), config)
      redactStructuredLogEntry(makeEntry({ message: "calling api with sk-fedcba654321" }), config)

      const patterns = replaceSpy.mock.calls
        .map(([pattern]) => pattern)
        .filter((pattern): pattern is RegExp => pattern instanceof RegExp)
      expect(patterns).toHaveLength(2)
      expect(patterns[1]).toBe(patterns[0])
    } finally {
      replaceSpy.mockRestore()
    }
  })

  it("ignores invalid regex patterns instead of throwing", () => {
    const config: LoggerRedactionConfig = {
      ...REDACTION,
      redactPatterns: ["[invalid"],
    }
    expect(() => redactStructuredLogEntry(makeEntry({ message: "ok" }), config)).not.toThrow()
  })

  it("recursively redacts arrays and nested objects", () => {
    const entry = makeEntry({
      data: {
        users: [
          { name: "alice", password: "p1" },
          { name: "bob", password: "p2" },
        ],
        env: { SECRET: "shh", visible: 1 },
      },
    })
    const out = redactStructuredLogEntry(entry, REDACTION)
    expect(out.data).toEqual({
      users: [
        { name: "alice", password: REPLACEMENT },
        { name: "bob", password: REPLACEMENT },
      ],
      env: { SECRET: REPLACEMENT, visible: 1 },
    })
  })

  it("fails closed past maxDepth by replacing deeply nested objects with replacement", () => {
    const config: LoggerRedactionConfig = { ...REDACTION, maxDepth: 1 }
    const entry = makeEntry({
      data: {
        level1: { password: "should-not-leak-past-max-depth", n: 1 },
      },
    })
    const out = redactStructuredLogEntry(entry, config) as StructuredLogEntry
    // depth-1 fails closed rather than passing unredacted nested objects through.
    expect(out.data).toEqual({
      level1: REPLACEMENT,
    })
  })

  it("redacts camelCase privateKey and high-confidence credential patterns while preserving non-secret diagnostic keys", () => {
    const out = redactStructuredLogEntry(
      makeEntry({
        message:
          "key=AIzaSySecret12345?key=secretval123&q=hi sk-proj-abcdefghijklmnopqrstuvwxyz0123 AKIAIOSFODNN7EXAMPLE eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk https://alice:s3cr3t@example.com/repo",
        data: {
          privateKey: "-----BEGIN RSA PRIVATE KEY-----\nMIIE...\n-----END RSA PRIVATE KEY-----",
          openaiApiKey: "my-key",
          bearerToken: "tok",
          // Non-secret diagnostic fields that must NOT be over-redacted
          maxTokens: 4096,
          llmTokens: 1200,
          promptTokens: 800,
          teamSessionId: "team-1",
          sessionIds: ["s-1", "s-2"],
          sdkSessionId: "sdk-1",
          parentSessionId: "parent-1",
          coordinatorSessionId: "coord-1",
          sessionCount: 3,
          includeSessions: true,
          includeApiKey: false,
          apiKeyRotationStrategy: "round-robin",
        },
      }),
      REDACTION
    )
    expect(out.message).not.toContain("secretval123")
    expect(out.message).not.toContain("sk-proj-abcdefghijklmnopqrstuvwxyz0123")
    expect(out.message).not.toContain("AKIAIOSFODNN7EXAMPLE")
    expect(out.message).not.toContain("eyJhbGciOiJIUzI1NiJ9")
    expect(out.message).not.toContain("alice:s3cr3t")
    expect(out.data).toEqual({
      privateKey: REPLACEMENT,
      openaiApiKey: REPLACEMENT,
      bearerToken: REPLACEMENT,
      maxTokens: 4096,
      llmTokens: 1200,
      promptTokens: 800,
      teamSessionId: "team-1",
      sessionIds: ["s-1", "s-2"],
      sdkSessionId: "sdk-1",
      parentSessionId: "parent-1",
      coordinatorSessionId: "coord-1",
      sessionCount: 3,
      includeSessions: true,
      includeApiKey: false,
      apiKeyRotationStrategy: "round-robin",
    })
  })

  it("breaks circular references with the replacement marker", () => {
    type Cyclic = { name: string; self?: Cyclic }
    const cyclic: Cyclic = { name: "alice" }
    cyclic.self = cyclic
    const out = redactStructuredLogEntry(
      makeEntry({ data: { cyclic: cyclic as unknown as Record<string, unknown> } }),
      REDACTION
    )
    const data = out.data as { cyclic: { name: string; self: unknown } }
    expect(data.cyclic.name).toBe("alice")
    expect(data.cyclic.self).toBe(REPLACEMENT)
  })

  it("preserves non-cyclic shared (aliased) objects and guards short keys against substring false positives", () => {
    const shared = { ok: true, count: 2 }
    const out = redactStructuredLogEntry(
      makeEntry({
        data: {
          primary: shared,
          fallback: shared,
          profile: "default",
          curl: "enabled",
          filePath: "/tmp/x",
        },
      }),
      { ...REDACTION, redactKeys: [...REDACTION.redactKeys, "file", "url"] }
    )
    expect(out.data).toEqual({
      primary: { ok: true, count: 2 },
      fallback: { ok: true, count: 2 },
      profile: "default",
      curl: "enabled",
      filePath: REPLACEMENT,
    })
  })

  it("preserves primitives, dates, and missing data", () => {
    const date = new Date("2024-01-01T00:00:00Z")
    const out = redactStructuredLogEntry(
      makeEntry({
        data: { n: 42, b: true, big: BigInt(7), when: date, gone: null, miss: undefined },
      }),
      REDACTION
    )
    expect(out.data).toEqual({
      n: 42,
      b: true,
      big: BigInt(7),
      when: date.toISOString(),
      gone: null,
      miss: undefined,
    })

    const noData = redactStructuredLogEntry(makeEntry({ data: undefined }), REDACTION)
    expect(noData.data).toBeUndefined()
  })

  it("does not mutate the input entry", () => {
    const entry = makeEntry({ data: { password: "secret" } })
    const snapshot = JSON.stringify(entry)
    redactStructuredLogEntry(entry, REDACTION)
    expect(JSON.stringify(entry)).toBe(snapshot)
  })
})

describe("redactLogValue / redactLogText", () => {
  it("redacts sensitive keys and token patterns in a bare value", () => {
    const out = redactLogValue(
      { apiKey: "abc", nested: { note: "Bearer abc.def.ghi" }, keep: 3 },
      REDACTION
    ) as Record<string, unknown>
    expect(out.apiKey).toBe(REPLACEMENT)
    expect((out.nested as Record<string, unknown>).note).toBe(REPLACEMENT)
    expect(out.keep).toBe(3)
  })

  it("returns the input untouched when redaction is disabled", () => {
    const value = { token: "t" }
    expect(redactLogValue(value, { ...REDACTION, enabled: false })).toBe(value)
    expect(redactLogText("Bearer xyz", { ...REDACTION, enabled: false })).toBe("Bearer xyz")
  })

  it("applies text patterns to a string", () => {
    expect(redactLogText("failed with Bearer abc123", REDACTION)).toBe(`failed with ${REPLACEMENT}`)
  })
})
