jest.mock("@/lib/platform/detect", () => ({ isTauri: jest.fn(() => false) }))
jest.mock("@/lib/platform/os", () => ({ detectOsFamily: jest.fn(() => "macos") }))
jest.mock("@/lib/tauri/command-descriptors", () => ({ isLocalOnlyCommand: jest.fn(() => true) }))
import { readFileSync } from "node:fs"
import { isTauri } from "@/lib/platform/detect"
import { isLocalOnlyCommand } from "@/lib/tauri/command-descriptors"
import {
  artifactAppEntryCommands,
  artifactAppsEnabled,
  artifactAppsUnavailableReason,
  currentArtifactAppsUnavailableReason,
} from "./flag"

describe("artifact apps flag", () => {
  it("is dormant without the explicit build flag", () => {
    expect(artifactAppsUnavailableReason("macos", {})).toBe("build")
    expect(artifactAppsEnabled("macos", {})).toBe(false)
    for (const flag of ["0", "off", "", "yes", "maybe"]) {
      expect(artifactAppsUnavailableReason("macos", { flag })).toBe("build")
    }
  })

  it("opens on macOS only with the explicit build flag", () => {
    expect(artifactAppsEnabled("macos", { flag: "1" })).toBe(true)
    expect(artifactAppsEnabled("macos", { flag: " ON " })).toBe(true)
    expect(artifactAppsEnabled("macos", { flag: "true" })).toBe(true)
  })

  it("keeps Windows closed until its own flag says its adapter passed", () => {
    expect(artifactAppsUnavailableReason("windows", { flag: "1" })).toBe("platform-pending")
    expect(artifactAppsEnabled("windows", { flag: "1", windowsFlag: "true" })).toBe(true)
    // The Windows flag alone does not open a build the release flag keeps closed.
    expect(artifactAppsUnavailableReason("windows", { windowsFlag: "true" })).toBe("build")
  })

  it("never offers Linux, mobile or an unknown platform", () => {
    for (const os of ["linux", "ios", "android", "unknown"] as const) {
      expect(artifactAppsUnavailableReason(os, { flag: "1", windowsFlag: "1" })).toBe("platform")
    }
  })
})

describe("currentArtifactAppsUnavailableReason", () => {
  function withEnv(vars: Record<string, string | undefined>, check: () => void) {
    const env = jest.replaceProperty(process, "env", { ...process.env, ...vars })
    try {
      check()
    } finally {
      env.restore()
    }
  }

  it("offers apps only inside the desktop shell", () => {
    withEnv({ NEXT_PUBLIC_COGNIA_ARTIFACT_APPS: "1" }, () => {
      expect(currentArtifactAppsUnavailableReason()).toBe("platform")
      ;(isTauri as jest.Mock).mockReturnValueOnce(true)
      expect(currentArtifactAppsUnavailableReason()).toBe(null)
    })
  })

  it("keeps this desktop build dormant even with the release flag enabled", () => {
    const manifest = jest.requireActual<typeof import("@/lib/tauri/command-descriptors")>(
      "@/lib/tauri/command-descriptors"
    )
    // A companion dispatch arm alone cannot establish a desktop registration.
    // build.rs generates this permission from the actual handler list.
    const permission = readFileSync("src-tauri/permissions/all-app-commands.toml", "utf8")
    for (const command of Object.values(artifactAppEntryCommands)) {
      expect(manifest.isLocalOnlyCommand(command)).toBe(permission.includes(`"${command}"`))
    }
    const registered = jest.mocked(isLocalOnlyCommand)
    registered.mockImplementation(manifest.isLocalOnlyCommand)
    try {
      withEnv({ NEXT_PUBLIC_COGNIA_ARTIFACT_APPS: "1" }, () => {
        jest.mocked(isTauri).mockReturnValueOnce(true)
        expect(currentArtifactAppsUnavailableReason()).toBe("build")
      })
    } finally {
      registered.mockReturnValue(true)
    }
  })

  it.each([
    "artifact_app_entry_create",
    "artifact_app_entry_remove",
    "artifact_app_entry_status",
    "artifact_app_window_close",
  ])("keeps installation dormant if the desktop contract lacks %s", (missing) => {
    const registered = jest.mocked(isLocalOnlyCommand)
    registered.mockImplementation((command) => command !== missing)
    try {
      withEnv({ NEXT_PUBLIC_COGNIA_ARTIFACT_APPS: "1" }, () => {
        ;(isTauri as jest.Mock).mockReturnValueOnce(true)
        expect(currentArtifactAppsUnavailableReason()).toBe("build")
      })
    } finally {
      registered.mockReturnValue(true)
    }
  })

  // Rule 7: the native commands `native.ts` invokes are not built, so a
  // development build (`pnpm tauri dev`) is as dormant as a packaged one.
  it.each(["development", "production", "test"])(
    "reports `build` in a %s build without the explicit flag",
    (nodeEnv) => {
      withEnv({ NODE_ENV: nodeEnv, NEXT_PUBLIC_COGNIA_ARTIFACT_APPS: undefined }, () => {
        ;(isTauri as jest.Mock).mockReturnValueOnce(true)
        expect(currentArtifactAppsUnavailableReason()).toBe("build")
      })
    }
  )
})
