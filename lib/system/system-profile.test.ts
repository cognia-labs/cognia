/**
 * @jest-environment jsdom
 */

jest.mock("@/lib/app-version", () => ({ APP_VERSION: "0.2.0" }))

import {
  formatSystemBytes,
  formatSystemUptime,
  formatUnifiedDiagnostics,
  gatherSystemProfile,
} from "./system-profile"
import { REDACTED_HOST } from "@/lib/security/redact-diagnostics"

describe("system-profile (S1 / S2 / S4 / S7 / S9)", () => {
  it("formats bytes and uptimes cleanly", () => {
    expect(formatSystemBytes(null)).toBe("—")
    expect(formatSystemBytes(512)).toBe("512 B")
    expect(formatSystemBytes(2 * 1024 ** 3)).toBe("2.0 GB")
    expect(formatSystemUptime(null)).toBe("—")
    expect(formatSystemUptime(90_000)).toBe("1d 1h 0m")
  })

  it("gathers complete profile on web without collapsing to unavailable (S1)", async () => {
    const profile = await gatherSystemProfile()
    expect(profile.schemaVersion).toBe(1)
    expect(profile.shell).toBe("web")
    expect(profile.runtime.appVersion).toBe("0.2.0")
    expect(profile.host.os).not.toBe("")
    expect(profile.host.locale).toBeTruthy()
  })

  it("formats unified diagnostics with version and default redaction (S2 / S9)", async () => {
    const profile = await gatherSystemProfile({
      tauriDetailsLoader: async () => ({
        os: "macOS",
        osVersion: "15.3.1",
        kernelVersion: "24.3.0",
        arch: "aarch64",
        family: "unix",
        hostname: "Alice-MBP.local",
        cpu: "Apple M3 Max",
        cpuCount: 14,
        totalMemoryBytes: 36 * 1024 ** 3,
        usedMemoryBytes: 24 * 1024 ** 3,
        uptimeSec: 360_000,
        disks: [
          {
            mountPoint: "/",
            totalBytes: 1000 * 1024 ** 3,
            availableBytes: 184 * 1024 ** 3,
            isDataDirDisk: true,
          },
        ],
        gpus: [{ name: "Apple M3 Max", backend: "metal" }],
        power: { onAcPower: true, batteryLevel: 0.94, charging: true },
        appVersion: "0.2.0",
        tauriVersion: "2.5.1",
        profile: "release",
        enabledFeatures: ["apple-vision"],
      }),
      dataDirLoader: async () => "/Users/alice/Library/Application Support/com.cognia.app",
    })

    const redacted = formatUnifiedDiagnostics(profile, null, { redact: true })
    expect(redacted).toContain("App: Cognia 0.2.0")
    expect(redacted).toContain(REDACTED_HOST)
    expect(redacted).not.toContain("Alice-MBP")
    expect(redacted).not.toContain("/Users/alice")
    expect(redacted).toContain("~/Library/Application Support/com.cognia.app")
    expect(redacted).toContain("GPU Apple M3 Max")
    expect(redacted).toContain("Battery 94% (charging)")

    const raw = formatUnifiedDiagnostics(profile, null, { redact: false })
    expect(raw).toContain("Hostname: Alice-MBP.local")
    expect(raw).toContain("/Users/alice/Library/Application Support/com.cognia.app")
  })
})
