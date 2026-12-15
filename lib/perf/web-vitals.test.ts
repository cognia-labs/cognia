/** @jest-environment jsdom */

import {
  createWebVitalsStore,
  SOFT_VISIT_LIMIT,
  SOFT_VISIT_IDENTITY_LIMIT,
  type WebVitalVisitSummary,
  WEB_VITAL_NAMES,
  WEB_VITALS_STORAGE_KEY,
  type WebVitalRecord,
} from "./web-vitals"
import { APP_VERSION } from "@/lib/app-version"
import {
  DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
  saveBehaviorTelemetrySettings,
} from "@/lib/telemetry/events/settings"

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  localStorage.clear()
})

const metric = {
  name: "LCP",
  id: "v4-123-456",
  value: 1250,
  delta: 1250,
  rating: "good",
  navigationType: "navigate",
  entries: [{ element: "private content" }],
}

/** An in-app navigation's sample, as Next reports it with `reportSoftNavs`. */
function soft(navigationId: string, overrides: Record<string, unknown> = {}) {
  return {
    ...metric,
    name: "FCP",
    id: `v6-soft-${navigationId}`,
    value: 5000,
    delta: 5000,
    rating: "poor",
    navigationType: "soft-navigation",
    navigationId,
    navigationURL: `https://app.example/workflows/editor?key=${navigationId}#private`,
    ...overrides,
  }
}

function setup(saved?: string, extra: Parameters<typeof createWebVitalsStore>[0] = {}) {
  let visits = 0
  const storage = new Map<string, string>(saved ? [[WEB_VITALS_STORAGE_KEY, saved]] : [])
  const report = jest.fn(async (_metric: WebVitalRecord, _options: { signal: AbortSignal }) => true)
  const store = createWebVitalsStore({
    storage: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => {
        storage.set(key, value)
      },
    },
    supportedEntryTypes: () => ["paint", "largest-contentful-paint", "event", "navigation"],
    supportsInteractionId: () => true,
    context: () => ({ route: "/chat?secret=hidden", runtime: "browser", appVersion: "1.0.0" }),
    report,
    now: () => 123,
    visitId: () => `visit-${++visits}`,
    ...extra,
  })
  cleanups.push(store.connect())
  return { store, storage, report }
}

describe("Web Vitals attribution", () => {
  it("files a measurement under this build's version and the route, whatever its spelling", () => {
    // Nothing sets NEXT_PUBLIC_APP_VERSION, so every record read "unknown";
    // and `/status.html` was reported apart from `/status`.
    window.history.replaceState(null, "", "/status.html")
    try {
      const { store } = setup(undefined, { context: undefined })
      store.updateSettings({ enabled: true })
      store.ingest(metric)
      expect(store.getSnapshot().metrics.LCP).toMatchObject({
        appVersion: APP_VERSION,
        route: "/status",
      })
      expect(APP_VERSION).not.toBe("unknown")
    } finally {
      window.history.replaceState(null, "", "/")
    }
  })
})

describe("Web Vitals collection controls", () => {
  it("does not replay local-only readings in a later summary on the same visit", () => {
    const reportVisit = jest.fn(async (_summary: WebVitalVisitSummary) => true)
    const { store } = setup(JSON.stringify({ enabled: true }), { reportVisit })
    store.ingest(metric)
    store.ingest(soft("nav-local"))
    store.updateSettings({ reporting: true })
    store.ingest({ ...metric, name: "INP", value: 130 })
    store.ingest(soft("nav-local", { name: "INP", value: 120 }))
    window.dispatchEvent(new Event("pagehide"))
    expect(reportVisit).toHaveBeenCalledTimes(2)
    for (const [summary] of reportVisit.mock.calls) {
      expect(summary.measuredMetrics).toBe("INP")
      expect(summary).not.toHaveProperty("lcpMs")
      expect(summary).not.toHaveProperty("fcpMs")
    }
    expect(store.getSnapshot().metrics.LCP?.value).toBe(metric.value)
  })

  it("withdraws pending summaries and drops a disabled metric from later revisions", () => {
    const reportVisit = jest.fn(
      async (_summary: unknown, _options: { signal: AbortSignal }) => true
    )
    const { store } = setup(JSON.stringify({ enabled: true, reporting: true }), { reportVisit })
    store.ingest(metric)
    window.dispatchEvent(new Event("pagehide"))
    store.updateSettings({ metrics: { ...store.getSnapshot().settings.metrics, LCP: false } })
    expect(reportVisit.mock.calls[0][1].signal.aborted).toBe(true)
    store.ingest({ ...metric, name: "INP", value: 130 })
    window.dispatchEvent(new Event("pagehide"))
    expect(reportVisit.mock.calls[1][0]).toMatchObject({ measuredMetrics: "INP", inpMs: 130 })
    expect(reportVisit.mock.calls[1][0]).not.toHaveProperty("lcpMs")
  })

  it("starts with session controls when the localStorage getter itself is blocked", () => {
    const original = Object.getOwnPropertyDescriptor(window, "localStorage")!
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("Storage blocked", "SecurityError")
      },
    })
    try {
      const store = createWebVitalsStore({
        get storage(): Storage {
          // jsdom can turn a throwing window property into undefined in the VM.
          return Object.getOwnPropertyDescriptor(window, "localStorage")!.get!.call(window)
        },
      })
      cleanups.push(store.connect())
      expect(store.getSnapshot().settings.enabled).toBe(false)
      store.updateSettings({ enabled: true })
      expect(store.getSnapshot().persistenceError).toBe(true)
      store.ingest(metric)
      expect(store.getSnapshot().metrics.LCP?.value).toBe(metric.value)
    } finally {
      Object.defineProperty(window, "localStorage", original)
    }
  })

  it("includes buffered shifts when collection was already enabled at first connect", () => {
    const { store } = setup(JSON.stringify({ enabled: true }), { perfNow: () => 1000 })
    store.ingest({
      ...metric,
      name: "CLS",
      value: 0.3,
      delta: 0.3,
      rating: "poor",
      entries: [{ startTime: 800, value: 0.3 }],
    })
    expect(store.getSnapshot().metrics.CLS?.value).toBe(0.3)
  })

  it("bounds paused soft-navigation state without admitting late callbacks after eviction", () => {
    const { store } = setup(JSON.stringify({ enabled: true }), { perfNow: () => 1000 })
    store.updateSettings({ enabled: false })
    for (let i = 0; i < 1000; i++) {
      store.ingest(soft("nav-" + i, { name: "CLS", value: 0.2, delta: 0.2 }))
    }
    for (const key of ["preEnableSoftNavIds", "lastObservedCls", "clsBaseline"] as const) {
      expect(store[key].size).toBeLessThanOrEqual(SOFT_VISIT_IDENTITY_LIMIT)
    }
    store.updateSettings({ enabled: true })
    store.ingest(soft("nav-0"))
    expect(store.getSnapshot().softNavigations).toEqual([])
    store.ingest(soft("new-nav", { navigationStartTime: 1200 }))
    expect(store.getSnapshot().softNavigations).toHaveLength(1)
  })

  it("starts disabled, does not retain or report callbacks, and persists explicit opt-in", () => {
    const { store, storage, report } = setup()
    store.ingest(metric)
    expect(store.getSnapshot().metrics).toEqual({})
    expect(report).not.toHaveBeenCalled()
    store.updateSettings({ enabled: true })
    store.ingest(metric)
    expect(store.getSnapshot().metrics.LCP).toEqual({
      name: "LCP",
      id: "v4-123-456",
      value: 1250,
      delta: 1250,
      rating: "good",
      navigationType: "navigate",
      navigationKind: "hard",
      visitId: "visit-1",
      route: "/chat",
      runtime: "browser",
      appVersion: "1.0.0",
      observedAt: 123,
    })
    expect(report).not.toHaveBeenCalled()
    expect(JSON.parse(storage.get(WEB_VITALS_STORAGE_KEY)!)).toMatchObject({
      enabled: true,
      reporting: false,
    })
    const reloaded = setup(storage.get(WEB_VITALS_STORAGE_KEY))
    expect(reloaded.store.getSnapshot().settings.enabled).toBe(true)
  })

  it("cancels pending sends immediately and clears disabled metric data without changing other toggles", () => {
    const { store, report } = setup()
    store.updateSettings({ enabled: true, reporting: true })
    store.ingest(metric)
    const signal = report.mock.calls[0][1].signal
    store.updateSettings({ metrics: { ...store.getSnapshot().settings.metrics, LCP: false } })
    expect(signal.aborted).toBe(true)
    expect(store.getSnapshot().metrics.LCP).toBeUndefined()
    store.ingest({ ...metric, value: 1500 })
    expect(report).toHaveBeenCalledTimes(1)
    store.ingest({ ...metric, name: "FCP", id: "v4-2", value: 250 })
    expect(report).toHaveBeenCalledTimes(2)
    const fcpSignal = report.mock.calls[1][1].signal
    store.updateSettings({ reporting: false })
    expect(fcpSignal.aborted).toBe(true)
    expect(store.getSnapshot().metrics.FCP?.value).toBe(250)
    store.ingest({ ...metric, name: "FCP", id: "v4-3", value: 300 })
    expect(store.getSnapshot().metrics.FCP?.value).toBe(300)
    expect(report).toHaveBeenCalledTimes(2)
    store.updateSettings({ enabled: false })
    expect(store.getSnapshot().metrics).toEqual({})
  })

  it("deduplicates repeated callbacks but retains updates and BFCache identities, bounded to six metrics", () => {
    const { store, report } = setup()
    store.updateSettings({ enabled: true, reporting: true })
    store.ingest(metric)
    store.ingest(metric)
    expect(report).toHaveBeenCalledTimes(1)
    store.ingest({ ...metric, value: 1350, delta: 100 })
    expect(report).toHaveBeenCalledTimes(2)
    // Strict Mode registers a duplicate observer with a different random id.
    store.ingest({ ...metric, id: "v4-duplicate", value: 1350, delta: 100 })
    expect(report).toHaveBeenCalledTimes(2)
    expect(store.getSnapshot().metrics.LCP?.id).toBe("v4-123-456")
    for (let i = 0; i < 100; i++) {
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }))
      store.ingest({ ...metric, id: `v4-${i}`, navigationType: "back-forward-cache" })
    }
    expect(Object.keys(store.getSnapshot().metrics)).toEqual(["LCP"])
    expect(store.getSnapshot().metrics.LCP?.navigationType).toBe("back-forward-cache")
    expect(store.getSnapshot().metrics.LCP?.id).toBe("v4-99")
    store.clear()
    store.ingest({ ...metric, id: "v4-99", navigationType: "back-forward-cache" })
    expect(store.getSnapshot().metrics).toEqual({})
  })

  it("forgets summary payloads when behavior telemetry consent changes", () => {
    const reportVisit = jest.fn(async (_summary: WebVitalVisitSummary) => true)
    const { store } = setup(JSON.stringify({ enabled: true, reporting: true }), { reportVisit })
    store.ingest(metric)
    saveBehaviorTelemetrySettings({ ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS, enabled: false })
    store.ingest({ ...metric, name: "FCP" })
    saveBehaviorTelemetrySettings({ ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS, enabled: true })
    store.ingest({ ...metric, name: "INP" })
    window.dispatchEvent(new Event("pagehide"))
    expect(reportVisit.mock.calls.map(([summary]) => summary.measuredMetrics)).toEqual(["INP"])
  })

  it("rejects late untimed observations from a previous collection interval", () => {
    const { store } = setup(JSON.stringify({ enabled: true }))
    store.ingest(soft("active"))
    store.updateSettings({ enabled: false })
    store.updateSettings({ enabled: true })
    store.ingest(soft("active", { name: "INP" }))
    expect(store.getSnapshot().softNavigations).toEqual([])
  })

  it("revokes queued reporting epochs across behavior telemetry OFF/ON", () => {
    const { store, report } = setup()
    store.updateSettings({ enabled: true, reporting: true })
    store.ingest(metric)
    const signal = report.mock.calls[0][1].signal
    saveBehaviorTelemetrySettings({ ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS, enabled: false })
    saveBehaviorTelemetrySettings({ ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS, enabled: true })
    expect(signal.aborted).toBe(true)
    store.ingest({ ...metric, value: 2000, delta: 750 })
    expect(report.mock.calls[1][1].signal.aborted).toBe(false)
  })

  it("keeps a slow in-app navigation apart from a fast page load (audit A07)", () => {
    const { store, report } = setup()
    store.updateSettings({ enabled: true, reporting: true })
    store.ingest({ ...metric, name: "FCP", id: "v6-hard", value: 50, delta: 50 })
    store.ingest(soft("2"))
    // Strict Mode's second observer reports the same navigation again.
    store.ingest(soft("2", { id: "v6-soft-duplicate" }))
    const snapshot = store.getSnapshot()
    expect(snapshot.metrics.FCP).toMatchObject({
      value: 50,
      navigationKind: "hard",
      visitId: "visit-1",
      route: "/chat",
    })
    expect(snapshot.softNavigations).toEqual([
      {
        visitId: "visit-2",
        route: "/workflows/editor",
        metrics: {
          FCP: expect.objectContaining({
            id: "v6-soft-2",
            value: 5000,
            navigationType: "soft-navigation",
            navigationKind: "soft",
            visitId: "visit-2",
            route: "/workflows/editor",
          }),
        },
      },
    ])
    expect(snapshot.softNavigationSupported).toBe(true)
    expect(
      report.mock.calls.map(([sent]) => [sent.value, sent.navigationKind, sent.visitId])
    ).toEqual([
      [50, "hard", "visit-1"],
      [5000, "soft", "visit-2"],
    ])
    // The URL is reduced to its route pattern; nothing else of it is kept.
    expect(JSON.stringify(snapshot)).not.toContain("key=")
  })

  it("groups one navigation's updates into one visit and keeps only the latest navigations", () => {
    const { store } = setup()
    store.updateSettings({ enabled: true })
    store.ingest(soft("1"))
    store.ingest(
      soft("1", { name: "CLS", id: "v6-cls-1", value: 0.01, delta: 0.01, rating: "good" })
    )
    store.ingest(
      soft("1", { name: "CLS", id: "v6-cls-1", value: 0.9, delta: 0.89, rating: "poor" })
    )
    expect(store.getSnapshot().softNavigations).toHaveLength(1)
    expect(store.getSnapshot().softNavigations[0].metrics.CLS).toMatchObject({
      id: "v6-cls-1",
      value: 0.9,
    })
    for (let index = 2; index <= SOFT_VISIT_LIMIT + 2; index++) store.ingest(soft(String(index)))
    const kept = store.getSnapshot().softNavigations
    expect(kept).toHaveLength(SOFT_VISIT_LIMIT)
    expect(kept.map((visit) => visit.metrics.FCP?.id)).toEqual(
      ["7", "6", "5", "4", "3"].map((id) => `v6-soft-${id}`)
    )
  })

  it.each([
    { name: "TTFB" },
    { navigationId: undefined },
    { navigationId: "https://private.example/" },
  ])("rejects an in-app navigation sample it cannot attribute %p", (invalid) => {
    const { store, report } = setup()
    store.updateSettings({ enabled: true, reporting: true })
    store.ingest(soft("2", invalid))
    expect(store.getSnapshot().softNavigations).toEqual([])
    expect(report).not.toHaveBeenCalled()
  })

  it("applies metric switches, Clear and a BFCache restore to in-app navigations too", () => {
    const { store } = setup()
    store.updateSettings({ enabled: true })
    store.ingest(soft("1"))
    store.ingest(soft("2", { name: "LCP", id: "v6-lcp-2" }))
    store.ingest(soft("2"))
    store.updateSettings({ metrics: { ...store.getSnapshot().settings.metrics, FCP: false } })
    expect(store.getSnapshot().softNavigations.map((visit) => Object.keys(visit.metrics))).toEqual([
      ["LCP"],
    ])
    store.clear()
    expect(store.getSnapshot().softNavigations).toEqual([])
    store.ingest(soft("2", { name: "LCP", id: "v6-lcp-2" }))
    expect(store.getSnapshot().softNavigations).toEqual([])
    store.ingest(soft("3", { name: "LCP", id: "v6-lcp-3" }))
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }))
    expect(store.getSnapshot().softNavigations).toEqual([])
  })

  it("reports whether the browser exposes soft navigations", () => {
    expect(
      setup(undefined, { supportsSoftNavigations: () => false }).store.getSnapshot()
        .softNavigationSupported
    ).toBe(false)
    expect(
      setup(undefined, {
        supportsSoftNavigations: (types) => types.includes("soft-navigation"),
        supportedEntryTypes: () => ["paint", "soft-navigation"],
      }).store.getSnapshot().softNavigationSupported
    ).toBe(true)
  })

  it("no longer lists FID, which Next never subscribes to (audit A07)", () => {
    expect(WEB_VITAL_NAMES).not.toContain("FID")
    const { store } = setup(undefined, { supportedEntryTypes: () => ["first-input", "paint"] })
    store.updateSettings({ enabled: true })
    store.ingest({ ...metric, name: "FID", value: 5, delta: 5 })
    expect(store.getSnapshot().supported).toEqual(["FCP"])
    expect(store.getSnapshot().metrics).toEqual({})
    expect(Object.keys(store.getSnapshot().settings.metrics)).not.toContain("FID")
  })

  it("does not advertise INP just because an old engine supports event entries", () => {
    const store = createWebVitalsStore({
      supportedEntryTypes: () => ["event"],
      supportsInteractionId: () => false,
    })
    cleanups.push(store.connect())
    expect(store.getSnapshot().supported).not.toContain("INP")
  })

  it.each([
    { value: Number.NaN },
    { value: -1 },
    { delta: Infinity },
    { name: "secret" },
    { id: "https://private.example/secret" },
    { rating: "unknown" },
    { navigationType: "invalid" },
  ])("rejects invalid input %p", (invalid) => {
    const { store, report } = setup()
    store.updateSettings({ enabled: true, reporting: true })
    store.ingest({ ...metric, ...invalid })
    expect(store.getSnapshot().metrics).toEqual({})
    expect(report).not.toHaveBeenCalled()
  })

  it("keeps the document's initial route when SPA navigation changes", () => {
    const context = { route: "/chat?q=secret", runtime: "tauri", appVersion: "1" }
    const store = createWebVitalsStore({ context: () => ({ ...context }) })
    const stop = store.connect()
    store.updateSettings({ enabled: true })
    context.route = "/performance"
    store.ingest(metric)
    expect(store.getSnapshot().metrics.LCP?.route).toBe("/chat")
    stop()
    store.ingest({ ...metric, value: 2000 })
    expect(store.getSnapshot().metrics.LCP?.value).toBe(1250)
  })

  it("synchronizes opt-out and storage clearing from another window", () => {
    const { store, storage, report } = setup()
    store.updateSettings({ enabled: true, reporting: true })
    store.ingest(metric)
    const signal = report.mock.calls[0][1].signal
    storage.delete(WEB_VITALS_STORAGE_KEY)
    window.dispatchEvent(new StorageEvent("storage", { key: null }))
    expect(store.getSnapshot().settings.enabled).toBe(false)
    expect(store.getSnapshot().metrics).toEqual({})
    expect(signal.aborted).toBe(true)
  })

  it("fails closed on corrupt storage, but supports session-only controls when storage throws", () => {
    expect(setup("not-json").store.getSnapshot().settings.enabled).toBe(false)
    const store = createWebVitalsStore({
      storage: {
        getItem: () => {
          throw new Error("denied")
        },
        setItem: () => {
          throw new Error("denied")
        },
      },
    })
    const stop = store.connect()
    expect(store.getSnapshot().settings.enabled).toBe(false)
    expect(() => store.updateSettings({ enabled: true })).not.toThrow()
    expect(store.getSnapshot().settings.enabled).toBe(true)
    expect(store.getSnapshot().persistenceError).toBe(true)
    store.updateSettings({ enabled: false })
    stop()
  })

  it("distinguishes unsupported metrics from pending and real zero measurements", () => {
    const { store } = setup()
    store.updateSettings({ enabled: true })
    expect(store.getSnapshot().supported).not.toContain("CLS")
    expect(store.getSnapshot().supported).toContain("LCP")
    expect(store.getSnapshot().metrics.LCP).toBeUndefined()
    store.ingest({ ...metric, name: "CLS", value: 0, delta: 0 })
    expect(store.getSnapshot().supported).toContain("CLS")
    expect(store.getSnapshot().metrics.CLS?.value).toBe(0)
  })
})

describe("Web Vitals audit fixes (UI04, UI06, UI08, UI13, UI14, UI15)", () => {
  it("preserves visitId and top-5 navigation order when a late update arrives after eviction (UI04/UI15)", () => {
    const { store, report } = setup()
    store.updateSettings({ enabled: true, reporting: true })
    store.ingest(soft("1", { name: "CLS", id: "m-1", value: 0.01, delta: 0.01, rating: "good" }))
    for (let index = 2; index <= 6; index += 1) {
      store.ingest(soft(String(index), { name: "FCP", id: `m-${index}` }))
    }
    expect(store.getSnapshot().softNavigations.map((v) => v.visitId)).toEqual([
      "visit-6",
      "visit-5",
      "visit-4",
      "visit-3",
      "visit-2",
    ])
    // Late CLS update for evicted navigation 1 reuses visit-1 and does not jump back to index 0.
    store.ingest(soft("1", { name: "CLS", id: "m-1", value: 0.9, delta: 0.89, rating: "poor" }))
    expect(store.getSnapshot().softNavigations.map((v) => v.visitId)).toEqual([
      "visit-6",
      "visit-5",
      "visit-4",
      "visit-3",
      "visit-2",
    ])
    const clsCalls = report.mock.calls.filter(([sent]) => sent.id === "m-1").map(([sent]) => sent)
    expect(clsCalls).toHaveLength(2)
    expect(clsCalls[0].visitId).toBe("visit-1")
    expect(clsCalls[1].visitId).toBe("visit-1")
  })

  it("keeps navigation order when an older visit's INP/CLS arrives after the next visit's FCP and revises visit summary (UI15)", () => {
    const reportVisit = jest.fn(async () => true)
    const { store } = setup(undefined, { reportVisit })
    store.updateSettings({ enabled: true, reporting: true })
    store.ingest(
      soft("nav-settings", {
        name: "FCP",
        id: "fcp-settings",
        navigationURL: "https://app.example/settings",
      })
    )
    store.ingest(
      soft("nav-workflows", {
        name: "FCP",
        id: "fcp-workflows",
        navigationURL: "https://app.example/workflows",
      })
    )
    // Starting nav-workflows flushes nav-settings summary revision 1.
    expect(reportVisit).toHaveBeenCalledWith(
      expect.objectContaining({ visitId: "visit-1", revision: 1, route: "/settings" }),
      expect.any(Object)
    )
    // Late INP from /settings arrives after /workflows FCP.
    store.ingest(
      soft("nav-settings", {
        name: "INP",
        id: "inp-settings",
        value: 280,
        delta: 280,
        rating: "needs-improvement",
        navigationURL: "https://app.example/settings",
        entries: [{ startTime: 100, processingStart: 110, processingEnd: 130, duration: 280 }],
      })
    )
    expect(store.getSnapshot().softNavigations.map((v) => v.route)).toEqual([
      "/workflows",
      "/settings",
    ])
    expect(store.getSnapshot().softNavigations[1].metrics.INP?.interactionPhase).toBe(
      "presentation"
    )
    // Late update emits an idempotent revision 2 under the same visitId.
    expect(reportVisit).toHaveBeenLastCalledWith(
      expect.objectContaining({ visitId: "visit-1", revision: 2, inpMs: 280 }),
      expect.any(Object)
    )
  })

  it("separates paused CLS shifts, rejects pre-enable soft navigations, and syncs cross-tab opt-out on BFCache (UI13/UI14)", () => {
    let clock = 500
    const { store, storage, report } = setup(undefined, { perfNow: () => clock })
    // Shift and soft navigation happen before collection is enabled.
    store.ingest({
      ...metric,
      name: "CLS",
      id: "cls-1",
      value: 0.12,
      delta: 0.12,
      rating: "needs-improvement",
    })
    store.ingest(soft("pre-nav", { entries: [{ startTime: 100 }] }))

    clock = 1000
    store.updateSettings({ enabled: true, reporting: true })
    // Pre-enable soft navigation is rejected.
    store.ingest(soft("pre-nav", { entries: [{ startTime: 100 }] }))
    store.ingest(soft("pre-nav-buffered", { entries: [{ startTime: 400 }] }))
    expect(store.getSnapshot().softNavigations).toEqual([])

    // Only shifts AFTER re-enable count; pre-enable 0.12 is subtracted.
    store.ingest({
      ...metric,
      name: "CLS",
      id: "cls-1",
      value: 0.12,
      delta: 0,
      rating: "needs-improvement",
    })
    expect(store.getSnapshot().metrics.CLS).toBeUndefined()
    store.ingest({
      ...metric,
      name: "CLS",
      id: "cls-1",
      value: 0.15,
      delta: 0.03,
      rating: "needs-improvement",
    })
    expect(store.getSnapshot().metrics.CLS?.value).toBeCloseTo(0.03, 5)
    expect(store.getSnapshot().metrics.CLS?.rating).toBe("good")

    // BFCache restore is categorized separately from hard network load.
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }))
    store.ingest({
      ...metric,
      name: "TTFB",
      id: "ttfb-bfc",
      value: 0,
      delta: 0,
      rating: "good",
      navigationType: "back-forward-cache",
    })
    expect(store.getSnapshot().pageLoadKind).toBe("bfcache")
    expect(store.getSnapshot().metrics.TTFB?.navigationKind).toBe("bfcache")

    // Cross-tab opt-out written to storage while frozen in BFCache blocks restored callback immediately.
    const callsBeforeOptOut = report.mock.calls.length
    storage.set(WEB_VITALS_STORAGE_KEY, JSON.stringify({ enabled: false, reporting: false }))
    store.ingest({
      ...metric,
      name: "TTFB",
      id: "ttfb-bfc-2",
      value: 0,
      delta: 0,
      rating: "good",
      navigationType: "back-forward-cache",
    })
    expect(store.getSnapshot().settings.enabled).toBe(false)
    expect(report).toHaveBeenCalledTimes(callsBeforeOptOut)
  })

  it("records per-metric delivery receipts in the snapshot (UI06)", async () => {
    const report = jest
      .fn()
      .mockResolvedValueOnce({ delivered: [], failed: ["otlp"] })
      .mockResolvedValueOnce({ delivered: [], failed: [], skippedReason: "sampled-out" })
      .mockResolvedValueOnce({ delivered: ["local", "otlp"], failed: [] })
    const { store } = setup(undefined, { report })
    store.updateSettings({ enabled: true, reporting: true })

    store.ingest({ ...metric, name: "LCP", id: "lcp-1", value: 1200 })
    await Promise.resolve()
    await Promise.resolve()
    expect(store.getSnapshot().delivery.LCP).toMatchObject({ status: "failed", failed: ["otlp"] })

    store.ingest({ ...metric, name: "FCP", id: "fcp-1", value: 400 })
    await Promise.resolve()
    await Promise.resolve()
    expect(store.getSnapshot().delivery.FCP).toMatchObject({ status: "sampled-out" })

    store.ingest({ ...metric, name: "TTFB", id: "ttfb-1", value: 120 })
    await Promise.resolve()
    await Promise.resolve()
    expect(store.getSnapshot().delivery.TTFB).toMatchObject({
      status: "delivered",
      delivered: ["local", "otlp"],
    })
  })

  it("handles single-metric disable without poisoning soft navs, filters CLS by entry timestamps, never replays local-only visits, and never masks remote failures with local Dexie (UI06/UI13/UI15)", async () => {
    let clock = 500
    const reportVisit = jest.fn(async () => true)
    const report = jest
      .fn()
      .mockResolvedValueOnce({ delivered: ["local"], failed: ["otlp"] })
      .mockResolvedValueOnce({ delivered: ["local"], failed: [] })
    const { store } = setup(undefined, { perfNow: () => clock, report, reportVisit })

    // Enable collection locally with reporting OFF.
    clock = 1000
    store.updateSettings({ enabled: true, reporting: false })
    store.ingest({ ...metric, name: "LCP", id: "lcp-local", value: 1100 })
    // Disabling FCP must NOT block LCP on a subsequent soft navigation (P1-1).
    store.updateSettings({ metrics: { ...store.getSnapshot().settings.metrics, FCP: false } })
    store.ingest(soft("nav-live", { name: "FCP", id: "fcp-ignored", navigationStartTime: 1100 }))
    store.ingest(
      soft("nav-live", { name: "LCP", id: "lcp-kept", value: 900, navigationStartTime: 1100 })
    )
    expect(store.getSnapshot().softNavigations).toHaveLength(1)
    expect(store.getSnapshot().softNavigations[0].metrics.LCP?.value).toBe(900)

    // Pre-enable soft FCP carrying empty entries[] + navigationStartTime < enabledSincePerfMs is rejected (P1-2).
    store.updateSettings({ metrics: { ...store.getSnapshot().settings.metrics, FCP: true } })
    store.ingest(
      soft("nav-old", { name: "FCP", id: "fcp-old", entries: [], navigationStartTime: 200 })
    )
    expect(store.getSnapshot().softNavigations.map((v) => v.metrics.FCP?.id)).not.toContain(
      "fcp-old"
    )

    // CLS entry-level active window filter ignores pre-enable shift (300ms) and keeps post-enable shift (1200ms) without mis-subtracting a new window (P1-2).
    store.ingest({
      ...metric,
      name: "CLS",
      id: "cls-entries",
      value: 0.25,
      delta: 0.25,
      rating: "poor",
      entries: [
        { startTime: 300, value: 0.2 },
        { startTime: 1200, value: 0.25 },
      ],
    })
    expect(store.getSnapshot().metrics.CLS?.value).toBeCloseTo(0.25, 5)
    expect(store.getSnapshot().metrics.CLS?.rating).toBe("needs-improvement")

    // Turning reporting ON must NOT replay visits collected while reporting was OFF (P1-3).
    store.updateSettings({ reporting: true })
    window.dispatchEvent(new Event("pagehide"))
    expect(reportVisit).not.toHaveBeenCalled()

    // Local Dexie success + remote OTLP failure must show partial-failure (NOT delivered); local-only shows local-only (P1-4).
    store.ingest({ ...metric, name: "TTFB", id: "ttfb-pf", value: 120 })
    await Promise.resolve()
    await Promise.resolve()
    expect(store.getSnapshot().delivery.TTFB?.status).toBe("partial-failure")

    store.ingest({ ...metric, name: "FCP", id: "fcp-lo", value: 300 })
    await Promise.resolve()
    await Promise.resolve()
    expect(store.getSnapshot().delivery.FCP?.status).toBe("local-only")
  })
})
