/** @jest-environment jsdom */

import {
  BEHAVIOR_TELEMETRY_STORAGE_KEY,
  DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
  configureBehaviorTelemetrySettings,
  getBehaviorTelemetrySettings,
  isBehaviorTelemetryEnabled,
  saveBehaviorTelemetrySettings,
  setBehaviorTelemetryEnabled,
  subscribeBehaviorTelemetrySettings,
} from "./settings"

beforeEach(() => {
  configureBehaviorTelemetrySettings(null)
  localStorage.clear()
})

it("defaults behavior telemetry off and persists explicit choices", () => {
  expect(isBehaviorTelemetryEnabled()).toBe(false)
  setBehaviorTelemetryEnabled(true)
  expect(JSON.parse(localStorage.getItem(BEHAVIOR_TELEMETRY_STORAGE_KEY) ?? "{}")).toMatchObject({
    enabled: true,
  })
  expect(isBehaviorTelemetryEnabled()).toBe(true)
  setBehaviorTelemetryEnabled(false)
  expect(isBehaviorTelemetryEnabled()).toBe(false)
})

it("defaults to private local capture with every lifecycle category available", () => {
  expect(getBehaviorTelemetrySettings()).toEqual(DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS)
  expect(DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS).toMatchObject({
    enabled: false,
    destinations: { local: true, remote: false },
    categories: {
      chat: true,
      workflow: true,
      connector: true,
      agentTeam: true,
      system: true,
    },
    sampleRate: 1,
    retentionDays: 30,
    maxStoredEvents: 10_000,
  })
})

it("migrates the legacy opt-in and sanitizes persisted limits", () => {
  localStorage.setItem(BEHAVIOR_TELEMETRY_STORAGE_KEY, "true")
  expect(getBehaviorTelemetrySettings()).toMatchObject({
    enabled: true,
    destinations: { local: true, remote: true },
  })

  saveBehaviorTelemetrySettings({
    ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
    enabled: true,
    sampleRate: 2,
    retentionDays: -1,
    maxStoredEvents: 99_999_999,
  })
  expect(getBehaviorTelemetrySettings()).toMatchObject({
    sampleRate: 1,
    retentionDays: 1,
    maxStoredEvents: 100_000,
  })
})

it("treats legacy opt-out, malformed JSON, and invalid partial shapes as safe defaults", () => {
  localStorage.setItem(BEHAVIOR_TELEMETRY_STORAGE_KEY, "false")
  expect(getBehaviorTelemetrySettings()).toEqual(DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS)

  localStorage.setItem(BEHAVIOR_TELEMETRY_STORAGE_KEY, "{not-json")
  expect(getBehaviorTelemetrySettings()).toEqual(DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS)

  localStorage.setItem(
    BEHAVIOR_TELEMETRY_STORAGE_KEY,
    JSON.stringify({
      enabled: "yes",
      destinations: [],
      categories: { chat: false, workflow: "no" },
      sampleRate: Number.NaN,
      retentionDays: 12.6,
      maxStoredEvents: 200.4,
    })
  )
  expect(getBehaviorTelemetrySettings()).toEqual({
    ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
    categories: { ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS.categories, chat: false },
    retentionDays: 13,
    maxStoredEvents: 200,
  })
})

it("fails closed when browser storage is unavailable or throws", () => {
  const getItem = jest.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new Error("storage denied")
  })
  expect(getBehaviorTelemetrySettings()).toEqual(DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS)
  getItem.mockRestore()

  const setItem = jest.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("storage denied")
  })
  expect(() => saveBehaviorTelemetrySettings(DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS)).not.toThrow()
  setItem.mockRestore()

  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: undefined })
  try {
    expect(getBehaviorTelemetrySettings()).toEqual(DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS)
    expect(() => saveBehaviorTelemetrySettings(DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS)).not.toThrow()
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "localStorage", descriptor)
  }
})

it("supports a host-owned runtime configuration without localStorage", () => {
  configureBehaviorTelemetrySettings({
    ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
    enabled: true,
    destinations: { local: true, remote: false },
    categories: { ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS.categories, chat: false },
    sampleRate: 0.25,
  })

  expect(getBehaviorTelemetrySettings()).toMatchObject({
    enabled: true,
    categories: { chat: false },
    sampleRate: 0.25,
  })
  setBehaviorTelemetryEnabled(false)
  expect(getBehaviorTelemetrySettings().enabled).toBe(false)
  expect(localStorage.getItem(BEHAVIOR_TELEMETRY_STORAGE_KEY)).toContain('"enabled":false')
})

it("does not let a telemetry lifecycle listener break consent saves", () => {
  const unsubscribe = subscribeBehaviorTelemetrySettings(() => {
    throw new Error("exporter failed")
  })

  expect(() => setBehaviorTelemetryEnabled(true)).not.toThrow()
  expect(getBehaviorTelemetrySettings().enabled).toBe(true)
  unsubscribe()
})

it("applies opt-out in memory immediately even when localStorage.setItem throws before hydration (audit UI12)", () => {
  localStorage.setItem(
    BEHAVIOR_TELEMETRY_STORAGE_KEY,
    JSON.stringify({ ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS, enabled: true })
  )
  expect(isBehaviorTelemetryEnabled()).toBe(true)

  const setItem = jest.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("quota exceeded", "QuotaExceededError")
  })
  try {
    saveBehaviorTelemetrySettings({ ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS, enabled: false })
    expect(isBehaviorTelemetryEnabled()).toBe(false)
  } finally {
    setItem.mockRestore()
  }
})

it("propagates peer-window storage opt-out into hydrated runtime settings and notifies listeners (audit A02)", () => {
  configureBehaviorTelemetrySettings({
    ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
    enabled: true,
    destinations: { local: true, remote: true },
  })
  const listener = jest.fn()
  const unsubscribe = subscribeBehaviorTelemetrySettings(listener)
  try {
    const nextRaw = JSON.stringify({
      ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
      enabled: false,
    })
    localStorage.setItem(BEHAVIOR_TELEMETRY_STORAGE_KEY, nextRaw)
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: BEHAVIOR_TELEMETRY_STORAGE_KEY,
        newValue: nextRaw,
      })
    )

    expect(isBehaviorTelemetryEnabled()).toBe(false)
    expect(listener).toHaveBeenCalledWith(
      expect.objectContaining({ enabled: true }),
      expect.objectContaining({ enabled: false })
    )
  } finally {
    unsubscribe()
  }
})

it("delivers pre-mutation previous settings on cross-tab storage opt-out when runtimeSettings is null (WTA-02)", () => {
  const prevRaw = JSON.stringify({
    ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
    enabled: true,
    destinations: { local: true, remote: true },
    categories: { ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS.categories, workflow: true },
  })
  const nextRaw = JSON.stringify({
    ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
    enabled: true,
    destinations: { local: true, remote: true },
    categories: { ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS.categories, workflow: false },
  })
  localStorage.setItem(BEHAVIOR_TELEMETRY_STORAGE_KEY, prevRaw)
  expect(getBehaviorTelemetrySettings().categories.workflow).toBe(true)

  const listener = jest.fn()
  const unsubscribe = subscribeBehaviorTelemetrySettings(listener)
  try {
    // Peer tab writes `nextRaw` into localStorage BEFORE this tab receives StorageEvent.
    localStorage.setItem(BEHAVIOR_TELEMETRY_STORAGE_KEY, nextRaw)
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: BEHAVIOR_TELEMETRY_STORAGE_KEY,
        oldValue: prevRaw,
        newValue: nextRaw,
      })
    )

    expect(listener).toHaveBeenCalledWith(
      expect.objectContaining({ categories: expect.objectContaining({ workflow: true }) }),
      expect.objectContaining({ categories: expect.objectContaining({ workflow: false }) })
    )
  } finally {
    unsubscribe()
  }
})
