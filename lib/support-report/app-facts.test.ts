import { APP_VERSION } from "@/lib/app-version"

import {
  formatDiagnostics,
  gatherDiagnostics,
  redactHomePath,
  type DiagnosticsFacts,
} from "./app-facts"

function facts(overrides: Partial<DiagnosticsFacts> = {}): DiagnosticsFacts {
  return {
    name: "Cognia",
    version: "1.2.3",
    channel: "stable",
    commit: "abc1234",
    buildTime: "2026-06-11T00:00:00Z",
    tauri: "2.9.0",
    react: "19.0.0",
    engine: "Chromium 130",
    platform: "Win32",
    ...overrides,
  }
}

describe("formatDiagnostics", () => {
  it("renders a labelled block with the header line", () => {
    const text = formatDiagnostics(facts())
    expect(text.split("\n")[0]).toBe("Cognia 1.2.3 (stable)")
    expect(text).toContain("Commit:   abc1234")
    expect(text).toContain("Tauri:    2.9.0")
    expect(text).toContain("Engine:   Chromium 130")
  })

  it("substitutes an em-dash for empty / null fields", () => {
    const text = formatDiagnostics(facts({ commit: "", tauri: null, engine: null }))
    expect(text).toContain("Commit:   —")
    expect(text).toContain("Tauri:    —")
    expect(text).toContain("Engine:   —")
  })
})

describe("gatherDiagnostics (live)", () => {
  it("collects the running app facts from app-metadata", async () => {
    const live = await gatherDiagnostics()
    expect(live.name).toBe("Cognia")
    expect(live.version).toBe(APP_VERSION)
    // node test env: not Tauri, so the Tauri version resolves to null.
    expect(live.tauri).toBeNull()
    expect(typeof live.react).toBe("string")
    expect(typeof live.platform).toBe("string")
    expect(formatDiagnostics(live)).toContain(`Cognia ${APP_VERSION}`)
  })
})

describe("redactHomePath", () => {
  it("scrubs macOS, Linux, Windows, extended-length, and embedded error home paths (G03)", () => {
    expect(redactHomePath("/Users/alice/Library/Application Support/Cognia")).toBe(
      "~/Library/Application Support/Cognia"
    )
    expect(redactHomePath("/private/Users/alice/tmp/log.txt")).toBe("~/tmp/log.txt")
    expect(redactHomePath("/home/bob/.config/cognia")).toBe("~/.config/cognia")
    expect(redactHomePath("C:\\Users\\alice\\AppData\\Roaming\\Cognia")).toBe(
      "~\\AppData\\Roaming\\Cognia"
    )
    expect(redactHomePath("\\\\?\\C:\\Users\\alice\\AppData\\Roaming\\Cognia")).toBe(
      "~\\AppData\\Roaming\\Cognia"
    )
    expect(redactHomePath("Failed to open /Users/alice/Documents/secret.db: EACCES")).toBe(
      "Failed to open ~/Documents/secret.db: EACCES"
    )
  })
})
