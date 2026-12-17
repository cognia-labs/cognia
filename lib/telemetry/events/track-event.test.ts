/** @jest-environment jsdom */

jest.mock("@/lib/db/behavior-events", () => ({ appendBehaviorEvent: jest.fn() }))
jest.mock("@cognia/redact", () => ({ hasNoLeakingPii: jest.fn(() => true) }))

import { hasNoLeakingPii } from "@cognia/redact"
import { appendBehaviorEvent } from "@/lib/db/behavior-events"
import {
  BEHAVIOR_TELEMETRY_STORAGE_KEY,
  DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
  saveBehaviorTelemetrySettings,
} from "./settings"
import {
  __TESTING__,
  configureBehaviorEventExporters,
  createOtlpBehaviorEventExporter,
  getBehaviorEventExporterHealthSnapshot,
  shutdownBehaviorEventExporters,
  trackEvent,
  trackEventDelivery,
} from "./track-event"

beforeEach(() => {
  localStorage.clear()
  jest.clearAllMocks()
  jest.mocked(hasNoLeakingPii).mockReturnValue(true)
  configureBehaviorEventExporters([])
})

it("fans one sanitized envelope out to independently configured remote destinations", async () => {
  localStorage.setItem(BEHAVIOR_TELEMETRY_STORAGE_KEY, "true")
  const managed = jest.fn().mockResolvedValue(undefined)
  const byo = jest.fn().mockResolvedValue(undefined)
  configureBehaviorEventExporters([
    { id: "posthog-managed", export: managed },
    { id: "posthog-byo", export: byo },
  ])

  await expect(
    trackEvent("chat.message.sent", {
      sessionId: "session-1",
      provider: "anthropic",
      surface: "chat",
    })
  ).resolves.toBe(true)

  const expected = expect.objectContaining({
    name: "chat.message.sent",
    category: "chat",
    at: expect.any(Number),
    attributes: {
      sessionId: "session-1",
      provider: "anthropic",
      surface: "chat",
    },
  })
  expect(managed).toHaveBeenCalledWith(expected)
  expect(byo).toHaveBeenCalledWith(expected)
})

it("is a real default-off switch", async () => {
  expect(
    await trackEvent("chat.message.sent", {
      sessionId: "s1",
      provider: "anthropic",
      surface: "chat",
    })
  ).toBe(false)
  expect(appendBehaviorEvent).not.toHaveBeenCalled()
})

it("stores opted-in events that do not have a session", async () => {
  localStorage.setItem(BEHAVIOR_TELEMETRY_STORAGE_KEY, "true")
  await trackEvent("workflow.run.started", { runId: "run-1", trigger: "trigger.manual" })
  expect(appendBehaviorEvent).toHaveBeenCalledWith(
    expect.objectContaining({ eventName: "workflow.run.started", sessionId: undefined }),
    { maxEntries: 10_000, maxAgeDays: 30 }
  )
})

it("stores locally and exports an OTLP LogRecord after opt-in", async () => {
  localStorage.setItem(BEHAVIOR_TELEMETRY_STORAGE_KEY, "true")
  const exportBody = jest.fn().mockResolvedValue(undefined)
  configureBehaviorEventExporters([createOtlpBehaviorEventExporter(exportBody)])

  expect(
    await trackEvent("chat.message.sent", {
      sessionId: "s1",
      provider: "anthropic",
      surface: "chat",
    })
  ).toBe(true)
  expect(appendBehaviorEvent).toHaveBeenCalledWith(
    expect.objectContaining({ eventName: "chat.message.sent", sessionId: "s1" }),
    { maxEntries: 10_000, maxAgeDays: 30 }
  )
  expect(exportBody).toHaveBeenCalledWith(
    expect.stringContaining('"event.name"'),
    expect.any(AbortSignal)
  )
})

it("keeps the remote sink independent when Dexie fails", async () => {
  localStorage.setItem(BEHAVIOR_TELEMETRY_STORAGE_KEY, "true")
  jest.mocked(appendBehaviorEvent).mockRejectedValueOnce(new Error("dexie unavailable"))
  const exportBody = jest.fn().mockResolvedValue(undefined)
  configureBehaviorEventExporters([createOtlpBehaviorEventExporter(exportBody)])

  await expect(
    trackEvent("workflow.run.started", { runId: "run-1", trigger: "trigger.schedule" })
  ).resolves.toBe(true)
  expect(exportBody).toHaveBeenCalledTimes(1)
})

it("keeps the local sink independent when remote export fails", async () => {
  localStorage.setItem(BEHAVIOR_TELEMETRY_STORAGE_KEY, "true")
  configureBehaviorEventExporters([
    createOtlpBehaviorEventExporter(
      jest.fn().mockRejectedValue(new Error("collector unavailable"))
    ),
  ])
  await expect(
    trackEvent("workflow.run.started", { runId: "run-2", trigger: "trigger.manual" })
  ).resolves.toBe(true)
  expect(appendBehaviorEvent).toHaveBeenCalledTimes(1)
})

it("reports the actual outcome of every attempted destination", async () => {
  localStorage.setItem(BEHAVIOR_TELEMETRY_STORAGE_KEY, "true")
  configureBehaviorEventExporters([
    {
      id: "posthog-managed",
      export: jest.fn().mockRejectedValue(new Error("managed unavailable")),
    },
    { id: "posthog-byo", export: jest.fn().mockResolvedValue(undefined) },
  ])

  await expect(
    trackEventDelivery("telemetry.posthog.test", { source: "settings" })
  ).resolves.toEqual({
    delivered: ["local", "posthog-byo"],
    failed: ["posthog-managed"],
  })
})

it("routes eligible events only to the independently enabled destinations", async () => {
  saveBehaviorTelemetrySettings({
    ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
    enabled: true,
    destinations: { local: false, remote: true },
  })
  const exportBody = jest.fn().mockResolvedValue(undefined)
  configureBehaviorEventExporters([createOtlpBehaviorEventExporter(exportBody)])

  await expect(
    trackEvent("connector.message.received", { adapterId: "a1", platform: "lark" })
  ).resolves.toBe(true)
  expect(appendBehaviorEvent).not.toHaveBeenCalled()
  expect(exportBody).toHaveBeenCalledTimes(1)
})

it("honors category consent and sampling before touching either destination", async () => {
  saveBehaviorTelemetrySettings({
    ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
    enabled: true,
    categories: { ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS.categories, connector: false },
  })
  configureBehaviorEventExporters([
    createOtlpBehaviorEventExporter(jest.fn().mockResolvedValue(undefined)),
  ])

  await expect(
    trackEvent("connector.message.received", { adapterId: "a1", platform: "lark" })
  ).resolves.toBe(false)
  expect(appendBehaviorEvent).not.toHaveBeenCalled()

  saveBehaviorTelemetrySettings({
    ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
    enabled: true,
    sampleRate: 0,
  })
  await expect(
    trackEvent("chat.message.sent", {
      sessionId: "s1",
      provider: "anthropic",
      surface: "chat",
    })
  ).resolves.toBe(false)
  expect(appendBehaviorEvent).not.toHaveBeenCalled()
})

it("samples fractional rates deterministically", async () => {
  saveBehaviorTelemetrySettings({
    ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
    enabled: true,
    sampleRate: 0.5,
  })
  const random = jest.spyOn(Math, "random")
  random.mockReturnValueOnce(0.49).mockReturnValueOnce(0.5)

  await expect(
    trackEvent("chat.message.sent", {
      sessionId: "accepted",
      provider: "anthropic",
      surface: "chat",
    })
  ).resolves.toBe(true)
  await expect(
    trackEvent("chat.message.sent", {
      sessionId: "rejected",
      provider: "anthropic",
      surface: "chat",
    })
  ).resolves.toBe(false)
  expect(appendBehaviorEvent).toHaveBeenCalledTimes(1)
  random.mockRestore()
})

it("holds a deterministic sampling decision for every event that shares a key (audit UI16)", async () => {
  __TESTING__.setSamplingSalt("fixed-salt-ui16")
  saveBehaviorTelemetrySettings({
    ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
    enabled: true,
    sampleRate: 0.5,
  })
  const attributes = { sessionId: "s", provider: "anthropic", surface: "chat" } as const
  let keptKey = ""
  let droppedKey = ""
  for (let index = 0; index < 200 && (!keptKey || !droppedKey); index += 1) {
    const candidate = `m-${index}`
    const score = __TESTING__.samplingScore(`chat.message.sent:${candidate}`)
    if (!keptKey && score < 0.5) keptKey = candidate
    if (!droppedKey && score >= 0.5) droppedKey = candidate
  }
  expect(keptKey).not.toBe("")
  expect(droppedKey).not.toBe("")

  await expect(trackEvent("chat.message.sent", attributes, { samplingKey: keptKey })).resolves.toBe(
    true
  )
  await expect(
    trackEvent("chat.message.sent", attributes, { samplingKey: droppedKey })
  ).resolves.toBe(false)
  // Hundreds of intervening keys never evict or flip the original measurement's decision.
  for (let index = 0; index < 400; index += 1) {
    await trackEvent("chat.message.sent", attributes, { samplingKey: `other-${index}` })
  }
  await expect(trackEvent("chat.message.sent", attributes, { samplingKey: keptKey })).resolves.toBe(
    true
  )
  await expect(
    trackEvent("chat.message.sent", attributes, { samplingKey: droppedKey })
  ).resolves.toBe(false)
  // Turning sampling off still wins over a measurement that was sampled in.
  saveBehaviorTelemetrySettings({
    ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
    enabled: true,
    sampleRate: 0,
  })
  await expect(trackEvent("chat.message.sent", attributes, { samplingKey: keptKey })).resolves.toBe(
    false
  )
})

it("aborts and rejects in-flight OTLP behavior exports on destination swap or opt-out (audit UI17)", async () => {
  saveBehaviorTelemetrySettings({
    ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
    enabled: true,
    destinations: { local: false, remote: true },
  })
  let observedSignal: AbortSignal | undefined
  let resolveSlow!: () => void
  const slowExporter = createOtlpBehaviorEventExporter((_body, signal) => {
    observedSignal = signal
    return new Promise<void>((resolve) => {
      resolveSlow = resolve
    })
  })
  configureBehaviorEventExporters([slowExporter])

  const inFlight = trackEventDelivery("app.screen.viewed", { route: "/performance" })
  expect(observedSignal).toBeDefined()
  expect(observedSignal?.aborted).toBe(false)

  // Replace destination and withdraw consent while the request is still in flight.
  configureBehaviorEventExporters([])
  saveBehaviorTelemetrySettings({ ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS, enabled: false })
  expect(observedSignal?.aborted).toBe(true)

  // Even if the underlying sender resolves later, it must not count as delivered.
  resolveSlow()
  await expect(inFlight).resolves.toEqual({ delivered: [], failed: ["otlp"] })
})

it("reports skippedReason when gates block delivery (audit UI06)", async () => {
  await expect(trackEventDelivery("app.screen.viewed", { route: "/" })).resolves.toEqual({
    delivered: [],
    failed: [],
    skippedReason: "disabled",
  })
  saveBehaviorTelemetrySettings({
    ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
    enabled: true,
    destinations: { local: false, remote: false },
  })
  await expect(trackEventDelivery("app.screen.viewed", { route: "/" })).resolves.toEqual({
    delivered: [],
    failed: [],
    skippedReason: "no-destinations",
  })
})

it("does not sample away an explicit PostHog test event", async () => {
  saveBehaviorTelemetrySettings({
    ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
    enabled: true,
    destinations: { local: false, remote: false },
    sampleRate: 0,
  })
  const managed = jest.fn().mockResolvedValue(undefined)
  configureBehaviorEventExporters([{ id: "posthog-managed", export: managed }])

  await expect(
    trackEventDelivery("telemetry.posthog.test", { source: "settings" })
  ).resolves.toEqual({ delivered: ["posthog-managed"], failed: [] })
  expect(managed).toHaveBeenCalledTimes(1)
})

it("returns false when no destination accepts the event", async () => {
  saveBehaviorTelemetrySettings({
    ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
    enabled: true,
    destinations: { local: false, remote: false },
  })
  await expect(
    trackEvent("workflow.run.started", { runId: "run-none", trigger: "manual" })
  ).resolves.toBe(false)

  saveBehaviorTelemetrySettings({
    ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
    enabled: true,
    destinations: { local: true, remote: true },
  })
  jest.mocked(appendBehaviorEvent).mockRejectedValueOnce(new Error("dexie unavailable"))
  configureBehaviorEventExporters([
    createOtlpBehaviorEventExporter(
      jest.fn().mockRejectedValue(new Error("collector unavailable"))
    ),
  ])
  await expect(
    trackEvent("workflow.run.started", { runId: "run-rejected", trigger: "manual" })
  ).resolves.toBe(false)
})

it("rejects attributes that fail the shared PII gate", async () => {
  localStorage.setItem(BEHAVIOR_TELEMETRY_STORAGE_KEY, "true")
  jest.mocked(hasNoLeakingPii).mockReturnValue(false)
  expect(
    await trackEvent("connector.message.received", { adapterId: "a1", platform: "email" })
  ).toBe(false)
  expect(appendBehaviorEvent).not.toHaveBeenCalled()
})

it("rejects malformed runtime attributes before persistence or export", async () => {
  localStorage.setItem(BEHAVIOR_TELEMETRY_STORAGE_KEY, "true")
  const exportBody = jest.fn().mockResolvedValue(undefined)
  configureBehaviorEventExporters([createOtlpBehaviorEventExporter(exportBody)])

  await expect(
    trackEvent("workflow.run.completed", {
      runId: "run-1",
      durationMs: Number.NaN,
    })
  ).resolves.toBe(false)
  await expect(
    trackEvent("connector.message.received", {
      adapterId: "a1",
      platform: { unsafe: true },
    } as never)
  ).resolves.toBe(false)
  await expect(
    trackEvent("workflow.run.completed", {
      runId: "x".repeat(513),
      durationMs: 1,
    })
  ).resolves.toBe(false)
  await expect(
    trackEvent("workflow.run.completed", {
      runId: "run-1",
      durationMs: 1,
      ["1invalid"]: true,
    } as never)
  ).resolves.toBe(false)
  await expect(trackEvent("workflow.run.completed", null as never)).resolves.toBe(false)
  await expect(trackEvent("workflow.run.completed", "invalid" as never)).resolves.toBe(false)
  await expect(trackEvent("workflow.run.completed", [] as never)).resolves.toBe(false)
  await expect(
    trackEvent(
      "workflow.run.completed",
      Object.fromEntries(Array.from({ length: 33 }, (_, index) => [`key${index}`, index])) as never
    )
  ).resolves.toBe(false)
  await expect(
    (trackEvent as (name: string, attributes: Record<string, unknown>) => Promise<boolean>)(
      "unknown.runtime.event",
      {}
    )
  ).resolves.toBe(false)
  expect(appendBehaviorEvent).not.toHaveBeenCalled()
  expect(exportBody).not.toHaveBeenCalled()
})

it("serializes boolean, numeric, and string attributes", () => {
  const body = JSON.parse(
    __TESTING__.toOtlpLogBody("telemetry.preference.changed", { enabled: true, count: 2 }, 10)
  )
  const records = body.resourceLogs[0].scopeLogs[0].logRecords
  expect(records[0].timeUnixNano).toBe("10000000")
  expect(records[0].attributes).toEqual(
    expect.arrayContaining([
      { key: "enabled", value: { boolValue: true } },
      { key: "count", value: { doubleValue: 2 } },
    ])
  )
})

it("closes only the exporters that a reconfigure actually removes", () => {
  const closeRetained = jest.fn()
  const closeRemoved = jest.fn()
  const retained = { id: "posthog-managed", export: jest.fn(), close: closeRetained }
  const removed = { id: "posthog-byo", export: jest.fn(), close: closeRemoved }

  configureBehaviorEventExporters([retained, removed])
  configureBehaviorEventExporters([retained])

  expect(closeRemoved).toHaveBeenCalledTimes(1)
  expect(closeRetained).not.toHaveBeenCalled()

  configureBehaviorEventExporters([])
  expect(closeRetained).toHaveBeenCalledTimes(1)
})

it("awaits exporter shutdown during a normal runtime teardown", async () => {
  const shutdown = jest.fn(async () => undefined)
  configureBehaviorEventExporters([
    { id: "posthog-managed", export: jest.fn(), close: jest.fn(), shutdown },
  ])

  await shutdownBehaviorEventExporters()

  expect(shutdown).toHaveBeenCalledTimes(1)
})

it("discards pending remote batches immediately when master consent is withdrawn", () => {
  const discardPending = jest.fn()
  const close = jest.fn()
  saveBehaviorTelemetrySettings({
    ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
    enabled: true,
  })
  configureBehaviorEventExporters([
    { id: "posthog-managed", export: jest.fn(), close, discardPending },
  ])

  saveBehaviorTelemetrySettings({
    ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
    enabled: false,
  })

  expect(discardPending).toHaveBeenCalledTimes(1)
  expect(close).not.toHaveBeenCalled()
})

it("exposes health for configured behavior exporters", () => {
  const getHealth = jest.fn(() => ({
    transport: "posthog-managed",
    status: "healthy" as const,
    queueDepth: 0,
    retryCount: 2,
    droppedEntries: 0,
    updatedAt: "2026-08-22T00:00:00.000Z",
  }))
  configureBehaviorEventExporters([
    { id: "posthog-managed", export: jest.fn(), getHealth },
    { id: "otlp", export: jest.fn() },
  ])

  expect(getBehaviorEventExporterHealthSnapshot()).toEqual({
    "posthog-managed": expect.objectContaining({ transport: "posthog-managed", retryCount: 2 }),
  })
})

it("does not persist or export an event canceled before delivery", async () => {
  localStorage.setItem(BEHAVIOR_TELEMETRY_STORAGE_KEY, "true")
  const exportBody = jest.fn().mockResolvedValue(undefined)
  configureBehaviorEventExporters([createOtlpBehaviorEventExporter(exportBody)])
  const controller = new AbortController()
  controller.abort()
  await expect(
    trackEvent("app.screen.viewed", { route: "/" }, { signal: controller.signal })
  ).resolves.toBe(false)
  expect(appendBehaviorEvent).not.toHaveBeenCalled()
  expect(exportBody).not.toHaveBeenCalled()
})

it("propagates event cancellation to the OTLP sender", async () => {
  localStorage.setItem(BEHAVIOR_TELEMETRY_STORAGE_KEY, "true")
  const exportBody = jest.fn().mockResolvedValue(undefined)
  configureBehaviorEventExporters([createOtlpBehaviorEventExporter(exportBody)])
  const controller = new AbortController()
  await trackEvent("app.screen.viewed", { route: "/" }, { signal: controller.signal })
  expect(exportBody).toHaveBeenCalledWith(expect.any(String), controller.signal)
})

it("drains in-flight OTLP requests on graceful shutdown and aborts them when remote destination consent is withdrawn (audit UI17)", async () => {
  saveBehaviorTelemetrySettings({
    ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
    enabled: true,
    destinations: { local: true, remote: true },
  })
  let resolveGraceful!: () => void
  const gracefulExporter = createOtlpBehaviorEventExporter(
    () =>
      new Promise<void>((resolve) => {
        resolveGraceful = resolve
      })
  )
  configureBehaviorEventExporters([gracefulExporter])
  const inFlight = trackEventDelivery("app.screen.viewed", { route: "/workflows" })
  const shutdownPromise = shutdownBehaviorEventExporters()
  resolveGraceful()
  await shutdownPromise
  await expect(inFlight).resolves.toEqual({ delivered: ["local", "otlp"], failed: [] })

  // Withdrawing only `destinations.remote` while `enabled` stays true aborts requiresRemoteConsent exporters.
  let remoteSignal: AbortSignal | undefined
  const remoteExporter = createOtlpBehaviorEventExporter((_body, signal) => {
    remoteSignal = signal
    return new Promise<void>(() => {})
  })
  configureBehaviorEventExporters([remoteExporter])
  const pending = trackEventDelivery("app.screen.viewed", { route: "/inbox" })
  expect(remoteSignal?.aborted).toBe(false)
  saveBehaviorTelemetrySettings({
    ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
    enabled: true,
    destinations: { local: true, remote: false },
  })
  expect(remoteSignal?.aborted).toBe(true)
  await expect(pending).resolves.toEqual({ delivered: ["local"], failed: ["otlp"] })
})

it("keeps or drops distinct lifecycle events together via correlationSamplingKey across restarts (WT-03)", async () => {
  saveBehaviorTelemetrySettings({
    ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
    enabled: true,
    sampleRate: 0.5,
  })
  let keptId = ""
  let droppedId = ""
  for (let index = 0; index < 200 && (!keptId || !droppedId); index += 1) {
    const candidate = `run_corr_${index}`
    const score = __TESTING__.correlationSamplingScore(`workflow.run:${candidate}`)
    if (!keptId && score < 0.5) keptId = candidate
    if (!droppedId && score >= 0.5) droppedId = candidate
  }
  expect(keptId).not.toBe("")
  expect(droppedId).not.toBe("")

  __TESTING__.setSamplingSalt("process-boot-1")
  await expect(
    trackEvent(
      "workflow.run.started",
      { runId: keptId, trigger: "trigger.manual" },
      { correlationSamplingKey: `workflow.run:${keptId}` }
    )
  ).resolves.toBe(true)
  await expect(
    trackEvent(
      "workflow.run.started",
      { runId: droppedId, trigger: "trigger.manual" },
      { correlationSamplingKey: `workflow.run:${droppedId}` }
    )
  ).resolves.toBe(false)

  // Simulate process restart with a fresh random samplingSalt: end events still match start.
  __TESTING__.setSamplingSalt("process-boot-2")
  await expect(
    trackEvent(
      "workflow.run.completed",
      { runId: keptId, durationMs: 10 },
      { correlationSamplingKey: `workflow.run:${keptId}` }
    )
  ).resolves.toBe(true)
  await expect(
    trackEvent(
      "workflow.run.completed",
      { runId: droppedId, durationMs: 10 },
      { correlationSamplingKey: `workflow.run:${droppedId}` }
    )
  ).resolves.toBe(false)
})

it("discards only the disabled category's pending and in-flight work when a category toggle turns off (WTA-02)", async () => {
  saveBehaviorTelemetrySettings({
    ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
    enabled: true,
    destinations: { local: false, remote: true },
  })
  const signals: Array<{ routeOrRun: string; signal?: AbortSignal }> = []
  let resolveChat!: () => void
  const otlp = createOtlpBehaviorEventExporter((body, signal) => {
    const isWorkflow = body.includes("workflow.run.started")
    signals.push({ routeOrRun: isWorkflow ? "workflow" : "chat", signal })
    if (isWorkflow) return new Promise<void>(() => {})
    return new Promise<void>((resolve) => {
      resolveChat = resolve
    })
  })
  const customDiscard = jest.fn()
  configureBehaviorEventExporters([
    otlp,
    {
      id: "custom-remote",
      export: jest.fn().mockResolvedValue(undefined),
      discardPending: customDiscard,
    },
  ])

  const workflowPending = trackEventDelivery("workflow.run.started", {
    runId: "run-opt-out",
    trigger: "trigger.manual",
  })
  const chatPending = trackEventDelivery("chat.message.sent", {
    sessionId: "s1",
    provider: "anthropic",
    surface: "chat",
  })

  saveBehaviorTelemetrySettings({
    ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
    enabled: true,
    destinations: { local: false, remote: true },
    categories: { ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS.categories, workflow: false },
  })

  expect(customDiscard).toHaveBeenCalledWith({ category: "workflow" })
  expect(signals.find((s) => s.routeOrRun === "workflow")?.signal?.aborted).toBe(true)
  expect(signals.find((s) => s.routeOrRun === "chat")?.signal?.aborted).toBe(false)

  resolveChat()
  await expect(workflowPending).resolves.toEqual({
    delivered: ["custom-remote"],
    failed: ["otlp"],
  })
  await expect(chatPending).resolves.toEqual({
    delivered: ["otlp", "custom-remote"],
    failed: [],
  })
})

it("does not leak an unhandledRejection when an OTLP behavior exporter rejects", async () => {
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason)
  }
  process.on("unhandledRejection", onUnhandled)
  try {
    saveBehaviorTelemetrySettings({
      ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
      enabled: true,
      destinations: { local: false, remote: true },
    })
    configureBehaviorEventExporters([
      createOtlpBehaviorEventExporter(async () => {
        throw new Error("otlp boom")
      }),
    ])
    await expect(trackEventDelivery("app.screen.viewed", { route: "/logs" })).resolves.toEqual({
      delivered: [],
      failed: ["otlp"],
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(unhandled).toEqual([])
  } finally {
    process.off("unhandledRejection", onUnhandled)
  }
})
