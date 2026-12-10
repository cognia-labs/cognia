/** @jest-environment jsdom */

jest.mock("@/lib/db/behavior-events", () => ({ appendBehaviorEvent: jest.fn() }))
jest.mock("@cognia/redact", () => ({ hasNoLeakingPii: jest.fn(() => true) }))

import { appendBehaviorEvent } from "@/lib/db/behavior-events"
import { DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS, saveBehaviorTelemetrySettings } from "./settings"
import {
  classifyBehaviorEventDelivery,
  configureBehaviorEventExporters,
  createOtlpBehaviorEventExporter,
  trackEventDelivery,
} from "./track-event"
import { beginTelemetryAttempt, resumeTelemetryAttempt } from "./attempt"
import { buildPostHogEventProperties } from "@/lib/telemetry/posthog-product"

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  jest.clearAllMocks()
  configureBehaviorEventExporters([])
})

describe("telemetry attempt lifecycle (#22, #23, #26, #27, #28, #29, #30)", () => {
  it("gives every step of a multi-step attempt one coherent sampling decision at 50% (#22)", async () => {
    saveBehaviorTelemetrySettings({
      ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
      enabled: true,
      sampleRate: 0.5,
    })

    let bothKept = 0
    let bothDropped = 0
    let split = 0
    for (let i = 0; i < 400; i += 1) {
      const attempt = beginTelemetryAttempt("chat", { attemptId: `att-${i}` })
      const start = await attempt.track("chat.message.sent", {
        sessionId: "s1",
        provider: "anthropic",
        surface: "chat",
      })
      const end = await attempt.track("chat.turn.completed", {
        sessionId: "s1",
        provider: "anthropic",
        surface: "chat",
        durationMs: 42,
      })
      const startKept = start.delivered.length > 0
      const endKept = end.delivered.length > 0
      if (startKept && endKept) bothKept += 1
      else if (!startKept && !endKept) bothDropped += 1
      else split += 1
    }

    expect(split).toBe(0)
    expect(bothKept).toBeGreaterThan(100)
    expect(bothDropped).toBeGreaterThan(100)
  })

  it("freezes the sampling decision across mid-attempt sampleRate changes and sessionStorage resume (#23)", async () => {
    saveBehaviorTelemetrySettings({
      ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
      enabled: true,
      sampleRate: 0.5,
    })

    // Find an attempt id that is sampled in at 0.5.
    let keptAttempt = beginTelemetryAttempt("chat", {
      attemptId: "seed-0",
      persistKey: "test-attempt",
    })
    for (let i = 1; i < 200 && !keptAttempt.sampledIn; i += 1) {
      keptAttempt = beginTelemetryAttempt("chat", {
        attemptId: `seed-${i}`,
        persistKey: "test-attempt",
      })
    }
    expect(keptAttempt.sampledIn).toBe(true)

    const start = await keptAttempt.track("chat.message.sent", {
      sessionId: "s1",
      provider: "anthropic",
      surface: "chat",
    })
    expect(start.delivered).toEqual(["local"])

    // Lower fractional sampleRate mid-attempt and simulate a reload resume.
    saveBehaviorTelemetrySettings({
      ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
      enabled: true,
      sampleRate: 0.01,
    })
    const resumed = resumeTelemetryAttempt("test-attempt", "chat")
    expect(resumed).not.toBeNull()
    const end = await resumed!.track("chat.turn.completed", {
      sessionId: "s1",
      provider: "anthropic",
      surface: "chat",
      durationMs: 12,
    })
    expect(end.delivered).toEqual(["local"])

    // Setting sampleRate to 0 still cuts off emission immediately.
    saveBehaviorTelemetrySettings({
      ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
      enabled: true,
      sampleRate: 0,
    })
    const afterZero = await resumed!.track("chat.turn.completed", {
      sessionId: "s1",
      provider: "anthropic",
      surface: "chat",
    })
    expect(afterZero.skippedReason).toBe("sampled-out")
    resumed!.clearPersisted()
    expect(resumeTelemetryAttempt("test-attempt", "chat")).toBeNull()
  })

  it("never retroactively emits an attempt that started before telemetry consent was enabled (#27)", async () => {
    saveBehaviorTelemetrySettings({
      ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
      enabled: false,
      sampleRate: 1,
    })
    const attempt = beginTelemetryAttempt("chat")
    expect(attempt.consentedAtStart).toBe(false)

    // User turns telemetry ON mid-attempt.
    saveBehaviorTelemetrySettings({
      ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
      enabled: true,
      sampleRate: 1,
    })
    const end = await attempt.track("chat.turn.completed", {
      sessionId: "s1",
      provider: "anthropic",
      surface: "chat",
    })
    expect(end.skippedReason).toBe("disabled")
    expect(appendBehaviorEvent).not.toHaveBeenCalled()
  })

  it("still blocks emission immediately if consent is withdrawn mid-attempt (#27)", async () => {
    saveBehaviorTelemetrySettings({
      ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
      enabled: true,
      sampleRate: 1,
    })
    const attempt = beginTelemetryAttempt("chat")
    expect(attempt.consentedAtStart).toBe(true)

    saveBehaviorTelemetrySettings({
      ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
      enabled: false,
      sampleRate: 1,
    })
    const end = await attempt.track("chat.turn.completed", {
      sessionId: "s1",
      provider: "anthropic",
      surface: "chat",
    })
    expect(end.skippedReason).toBe("disabled")
    expect(appendBehaviorEvent).not.toHaveBeenCalled()
  })

  it("rejects non-allowlisted runtime fields like title, fileId, and path before local or OTLP delivery (#28)", async () => {
    saveBehaviorTelemetrySettings({
      ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
      enabled: true,
      destinations: { local: true, remote: true },
    })
    const otlpBodies: string[] = []
    configureBehaviorEventExporters([
      createOtlpBehaviorEventExporter(async (body) => {
        otlpBodies.push(body)
      }),
    ])

    const withTitle = await trackEventDelivery("app.screen.viewed", {
      route: "/chat",
      title: "Private Doc Title",
    } as never)
    expect(withTitle.skippedReason).toBe("invalid")

    const withPath = await trackEventDelivery("app.screen.viewed", {
      route: "/chat",
      fileId: "file-secret-1",
      path: "/Users/alice/secret.ts",
    } as never)
    expect(withPath.skippedReason).toBe("invalid")

    const badEnum = await trackEventDelivery("chat.message.sent", {
      sessionId: "s1",
      provider: "anthropic",
      surface: "not-a-valid-surface" as never,
    })
    expect(badEnum.skippedReason).toBe("invalid")

    expect(appendBehaviorEvent).not.toHaveBeenCalled()
    expect(otlpBodies).toHaveLength(0)
  })

  it("distinguishes partial delivery from full delivery and attaches installation/sample metadata (#29, #30)", async () => {
    saveBehaviorTelemetrySettings({
      ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
      enabled: true,
      destinations: { local: true, remote: true },
      sampleRate: 1,
    })
    const otlpBodies: string[] = []
    configureBehaviorEventExporters([
      createOtlpBehaviorEventExporter(async (body) => {
        otlpBodies.push(body)
      }),
      {
        id: "posthog-managed",
        export: jest.fn().mockRejectedValue(new Error("network down")),
      },
    ])

    const delivery = await trackEventDelivery("app.screen.viewed", { route: "/chat" })
    expect(delivery).toEqual({
      delivered: ["local", "otlp"],
      failed: ["posthog-managed"],
    })
    expect(classifyBehaviorEventDelivery(delivery)).toBe("partial")
    expect(classifyBehaviorEventDelivery({ delivered: ["local"], failed: [] })).toBe("delivered")
    expect(classifyBehaviorEventDelivery({ delivered: [], failed: ["otlp"] })).toBe("failed")
    expect(
      classifyBehaviorEventDelivery({ delivered: [], failed: [], skippedReason: "disabled" })
    ).toBe("skipped")
    expect(classifyBehaviorEventDelivery({ delivered: [], failed: [] })).toBe("skipped")

    const parsedOtlp = JSON.parse(otlpBodies[0])
    const attrs = parsedOtlp.resourceLogs[0].scopeLogs[0].logRecords[0].attributes
    expect(attrs).toEqual(
      expect.arrayContaining([
        { key: "cognia.identity_scope", value: { stringValue: "installation" } },
        { key: "cognia.sample_rate", value: { doubleValue: 1 } },
      ])
    )

    const posthogProps = buildPostHogEventProperties(
      {
        name: "app.screen.viewed",
        category: "app",
        at: Date.now(),
        attributes: { route: "/chat" },
        sampleRate: 0.5,
      },
      { appVersion: "1.0.0", runtime: "browser" }
    )
    expect(posthogProps["cognia.identity_scope"]).toBe("installation")
    expect(posthogProps["cognia.sample_rate"]).toBe(0.5)
  })

  it("rejects cross-category emission, pre-consent storage writes, and ON->OFF->ON resurrection", async () => {
    saveBehaviorTelemetrySettings({
      ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
      enabled: false,
    })
    const offAttempt = beginTelemetryAttempt("app", { persistKey: "pre-consent-key" })
    expect(offAttempt.consentedAtStart).toBe(false)
    expect(sessionStorage.getItem("pre-consent-key")).toBeNull()

    saveBehaviorTelemetrySettings({
      ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
      enabled: true,
      categories: { ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS.categories, app: true, chat: false },
      sampleRate: 1,
    })
    const appAttempt = beginTelemetryAttempt("app", { persistKey: "app-key" })
    saveBehaviorTelemetrySettings({
      ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
      enabled: true,
      categories: { ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS.categories, app: true, chat: true },
      sampleRate: 1,
    })
    // Cross-category event on an `app` attempt must be rejected.
    const cross = await appAttempt.track("chat.message.sent", {
      sessionId: "s1",
      provider: "anthropic",
      surface: "chat",
    })
    expect(cross.skippedReason).toBe("invalid")

    // Withdrawing consent and later turning it back ON permanently invalidates the prior attempt.
    saveBehaviorTelemetrySettings({
      ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
      enabled: false,
      sampleRate: 1,
    })
    saveBehaviorTelemetrySettings({
      ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
      enabled: true,
      sampleRate: 1,
    })
    const resurrected = await appAttempt.track("app.screen.viewed", { route: "/chat" })
    expect(resurrected.skippedReason).toBe("disabled")
    expect(resumeTelemetryAttempt("app-key", "app")).toBeNull()
  })

  it("purges corrupted or impossible sessionStorage snapshots and rejects invalid frozenSampling rates", async () => {
    saveBehaviorTelemetrySettings({
      ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
      enabled: true,
      sampleRate: 1,
    })
    sessionStorage.setItem(
      "bad-inf",
      '{"attemptId":"a","category":"app","consentedAtStart":true,"sampledIn":true,"sampleRate":1e309,"startedAt":10,"consentEpoch":0}'
    )
    expect(resumeTelemetryAttempt("bad-inf", "app")).toBeNull()
    expect(sessionStorage.getItem("bad-inf")).toBeNull()

    sessionStorage.setItem(
      "bad-invariant",
      '{"attemptId":"a","category":"app","consentedAtStart":false,"sampledIn":true,"sampleRate":1,"startedAt":10,"consentEpoch":0}'
    )
    expect(resumeTelemetryAttempt("bad-invariant", "app")).toBeNull()
    expect(sessionStorage.getItem("bad-invariant")).toBeNull()

    const badFrozen = await trackEventDelivery(
      "app.screen.viewed",
      { route: "/chat" },
      { frozenSampling: { decision: "in", sampleRate: Number.POSITIVE_INFINITY } }
    )
    expect(badFrozen.skippedReason).toBe("invalid")

    const preservedShellRuntime = buildPostHogEventProperties(
      {
        name: "agent.execution.resolved",
        category: "system",
        at: Date.now(),
        attributes: {
          surface: "team",
          runtime: "claude-agent-sdk",
          routeKind: "direct",
          executionKind: "local",
          legacyMigrated: false,
        },
        sampleRate: 1,
      },
      { appVersion: "1.0.0", runtime: "tauri" }
    )
    expect(preservedShellRuntime["cognia.runtime"]).toBe("tauri")
    expect(preservedShellRuntime["cognia.event_runtime"]).toBe("claude-agent-sdk")
  })
})
