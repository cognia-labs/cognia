jest.mock("@/lib/platform/detect", () => ({ isTauri: jest.fn(() => false) }))
jest.mock("@/lib/platform/os", () => ({ detectOsFamily: jest.fn(() => "macos") }))
import { isTauri } from "@/lib/platform/detect"
import {
  artifactAppsEnabled,
  artifactAppsUnavailableReason,
  currentArtifactAppsUnavailableReason,
} from "./flag"

describe("artifact apps flag", () => {
  it("is dormant in a production build without the flag", () => {
    expect(artifactAppsUnavailableReason("macos", { nodeEnv: "production" })).toBe("build")
    expect(artifactAppsEnabled("macos", { nodeEnv: "production" })).toBe(false)
  })

  it("opens on macOS with the build flag, and in next dev unless turned off", () => {
    expect(artifactAppsEnabled("macos", { flag: "1", nodeEnv: "production" })).toBe(true)
    expect(artifactAppsEnabled("macos", { flag: "ON", nodeEnv: "production" })).toBe(true)
    expect(artifactAppsEnabled("macos", { nodeEnv: "development" })).toBe(true)
    expect(artifactAppsEnabled("macos", { flag: "off", nodeEnv: "development" })).toBe(false)
  })

  it("keeps Windows closed until its own flag says its adapter passed", () => {
    expect(artifactAppsUnavailableReason("windows", { flag: "1" })).toBe("platform-pending")
    expect(artifactAppsEnabled("windows", { flag: "1", windowsFlag: "true" })).toBe(true)
    expect(artifactAppsEnabled("windows", { windowsFlag: "true", nodeEnv: "production" })).toBe(
      false
    )
  })

  it("never offers Linux, mobile or an unknown platform", () => {
    for (const os of ["linux", "ios", "android", "unknown"] as const) {
      expect(artifactAppsUnavailableReason(os, { flag: "1", windowsFlag: "1" })).toBe("platform")
    }
  })
})

describe("currentArtifactAppsUnavailableReason", () => {
  it("offers apps only inside the desktop shell", () => {
    expect(currentArtifactAppsUnavailableReason()).toBe("platform")
    ;(isTauri as jest.Mock).mockReturnValueOnce(true)
    // Jest runs as `test`, not `development`: the build flag is off.
    expect(currentArtifactAppsUnavailableReason()).toBe("build")
  })
})
