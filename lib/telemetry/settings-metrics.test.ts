import {
  COMPACT_ROUTE_TO_SECTION,
  KNOWN_SETTINGS_SECTION_IDS,
  bucketTelemetryCount,
  canonicalSettingsSectionForCompactRoute,
  classifyProviderTestOutcome,
  classifySettingsErrorCode,
  normalizeKnownSettingControlId,
  normalizeKnownSettingsSectionId,
} from "./settings-metrics"

describe("settings-metrics", () => {
  it("buckets counts without exposing exact cardinalities", () => {
    expect(bucketTelemetryCount(-1)).toBe("0")
    expect(bucketTelemetryCount(0)).toBe("0")
    expect(bucketTelemetryCount(1)).toBe("1")
    expect(bucketTelemetryCount(2)).toBe("2_5")
    expect(bucketTelemetryCount(5)).toBe("2_5")
    expect(bucketTelemetryCount(6)).toBe("6_plus")
  })

  it("classifies errors into finite message-free classes", () => {
    expect(
      classifySettingsErrorCode(new DOMException("quota exceeded", "QuotaExceededError"))
    ).toBe("quota_exceeded")
    expect(classifySettingsErrorCode(new Error("HTTP 401 unauthorized"))).toBe("auth_error")
    expect(classifySettingsErrorCode(new Error("Request timed out"))).toBe("network_error")
    expect(classifySettingsErrorCode(new Error("IndexedDB write failed"))).toBe("storage_error")
    expect(classifySettingsErrorCode(new Error("Tauri IPC unavailable"))).toBe("host_error")
    expect(classifySettingsErrorCode(new Error("something unexpected"))).toBe("unknown")
  })

  it("classifies provider test outcomes cleanly", () => {
    expect(classifyProviderTestOutcome(null, true)).toBe("config_blocked")
    expect(classifyProviderTestOutcome({ success: true })).toBe("succeeded")
    expect(classifyProviderTestOutcome({ success: false, error: "403 Forbidden" })).toBe(
      "auth_error"
    )
    expect(classifyProviderTestOutcome({ success: false, error: "Network error" })).toBe(
      "network_error"
    )
    expect(classifyProviderTestOutcome({ success: false, error: "bad payload" })).toBe("failed")
  })

  it("maps compact /me/* routes to canonical desktop SettingsSectionId values (audit F06)", () => {
    expect(canonicalSettingsSectionForCompactRoute("/me/logs")).toBe("logs")
    expect(canonicalSettingsSectionForCompactRoute("/me/providers.html?tab=1")).toBe(
      "ai-connections"
    )
    expect(canonicalSettingsSectionForCompactRoute("/me/backup")).toBe("data")
    expect(canonicalSettingsSectionForCompactRoute("/me/maintenance")).toBe("data")
    expect(canonicalSettingsSectionForCompactRoute("/me/preferences")).toBe("appearance")
    expect(canonicalSettingsSectionForCompactRoute("/me/unknown-slug")).toBeNull()
    expect(canonicalSettingsSectionForCompactRoute("/settings")).toBeNull()
  })

  it("clamps focus control ids and section ids to registered allowlists (audit F06/F07)", () => {
    const allowed = new Set(["telemetry", "language"])
    expect(normalizeKnownSettingControlId("telemetry", allowed)).toBe("telemetry")
    expect(normalizeKnownSettingControlId("arbitrary-secret", allowed)).toBe("unknown")
    expect(normalizeKnownSettingControlId(null, allowed)).toBe("unknown")

    expect(normalizeKnownSettingsSectionId("logs")).toBe("logs")
    expect(normalizeKnownSettingsSectionId("customer-secret-slug")).toBe("unknown")
    expect(normalizeKnownSettingsSectionId(null)).toBe("unknown")

    // Every compact `/me/*` mapping must target a canonical desktop SettingsSectionId.
    for (const [route, sectionId] of Object.entries(COMPACT_ROUTE_TO_SECTION)) {
      expect({ route, valid: KNOWN_SETTINGS_SECTION_IDS.has(sectionId) }).toEqual({
        route,
        valid: true,
      })
    }
  })
})
