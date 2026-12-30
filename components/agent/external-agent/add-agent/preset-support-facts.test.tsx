/** @jest-environment jsdom */

import { render, screen, within } from "@testing-library/react"

import en from "@/i18n/messages/en.json"
import zh from "@/i18n/messages/zh-CN.json"
import { buildPresetSupportMatrix } from "@/lib/agent-ecosystem/preset-support"
import type { InstalledRuntime } from "@/lib/ai/agent/external/config/installed-runtimes"
import {
  __resetDynamicPresetsForTesting,
  registerPreset,
} from "@/lib/ai/agent/external/config/presets"

import { PresetSupportFacts } from "./preset-support-facts"

const copy = en.externalAgent.support
const runtimes = en.externalAgent.runtimes

function installed(overrides: Partial<InstalledRuntime> = {}): InstalledRuntime {
  return {
    runtimeId: "goose",
    command: "goose",
    resolution: "installed",
    executablePath: "/usr/local/bin/goose",
    version: "1.52.0",
    detail: null,
    ...overrides,
  }
}

function renderFacts(presetId: string, runtime?: InstalledRuntime) {
  return render(<PresetSupportFacts presetId={presetId} detection={{ forPreset: () => runtime }} />)
}

function fact(label: string): HTMLElement {
  return screen.getByText(label).parentElement!
}

afterEach(() => __resetDynamicPresetsForTesting())

describe("PresetSupportFacts", () => {
  it("answers place, version, testing and closed sessions, then each surface", () => {
    renderFacts("codex-app-server")
    expect(fact(copy.placeLabel)).toHaveTextContent(copy.place.host)
    expect(fact(copy.placeLabel)).toHaveTextContent("macOS, Linux, Windows")
    expect(fact(copy.testedLabel)).toHaveTextContent("0.150.1")
    expect(fact(runtimes.resumeLabel)).toHaveTextContent(runtimes.resume.native)
    for (const surface of ["picker", "cli", "subtask", "sandbox", "history"]) {
      expect(screen.getByTestId(`support-${surface}`)).toHaveAttribute("data-state", "yes")
    }
  })

  it("lists platforms only for an engine that runs on the user's computer", () => {
    renderFacts("opencode-remote")
    expect(fact(copy.placeLabel)).toHaveTextContent(copy.place.remote)
    expect(fact(copy.placeLabel)).not.toHaveTextContent("macOS")
  })

  it("says the state in words, not only with an icon", () => {
    renderFacts("claude-code")
    expect(
      within(screen.getByTestId("support-history")).getByText(copy.state.unknown)
    ).toBeInTheDocument()
    expect(within(screen.getByTestId("support-cli")).getByText(copy.state.yes)).toBeInTheDocument()
  })

  it("does not turn an unknown into support", () => {
    renderFacts("claude-code")
    expect(fact(runtimes.resumeLabel)).toHaveTextContent(runtimes.resume.negotiated)
    expect(fact(copy.testedLabel)).toHaveTextContent(copy.testedNone)
    expect(fact(runtimes.detectedVersion)).toHaveTextContent(copy.installedUnknown)
    expect(screen.getByTestId("support-history")).toHaveAttribute("data-state", "unknown")
    // Bundled, but at a version nobody has tested.
    expect(screen.getByTestId("support-sandbox")).toHaveTextContent(
      runtimes.verdict.supportedUncertified
    )
  })

  it.each([
    ["a tested version", installed(), `1.52.0 · ${runtimes.verdict.certified}`],
    [
      "an untested version",
      installed({ version: "1.60.0" }),
      `1.60.0 · ${runtimes.verdict.supportedUncertified}`,
    ],
    [
      "a version out of range",
      installed({ version: "0.9.0" }),
      `0.9.0 · ${runtimes.verdict.unsupported}`,
    ],
    ["a program with no readable version", installed({ version: null }), copy.installedNoVersion],
    ["a missing program", installed({ resolution: "missing" }), runtimes.verdict.missing],
    [
      "a program fetched on launch",
      installed({ resolution: "package-runner" }),
      en.externalAgent.detectionPackageRunner,
    ],
    [
      "an engine that is not on this computer",
      installed({ resolution: "not-local" }),
      en.externalAgent.detectionNotLocal,
    ],
  ])("describes %s", (_case, runtime, text) => {
    renderFacts("goose", runtime)
    expect(fact(runtimes.detectedVersion)).toHaveTextContent(text)
  })

  it("warns that a sandbox build does not cover Alpine images", () => {
    renderFacts("droid")
    expect(screen.getByTestId("support-sandbox")).toHaveTextContent("not for Alpine images")
  })

  it("says a plugin's engine is not on record instead of calling it untested", () => {
    registerPreset(
      "plugin-agent",
      {
        name: "Plugin agent",
        description: "",
        protocol: "acp",
        transport: "stdio",
        process: { command: "plugin-agent", args: [] },
        supportTier: "executable",
        defaultPermissionMode: "default",
        tags: [],
      },
      { pluginId: "some.plugin" }
    )
    renderFacts("plugin-agent")
    expect(fact(copy.testedLabel)).toHaveTextContent(copy.testedUnlisted)
    expect(screen.getByTestId("support-sandbox")).toHaveAttribute("data-state", "unknown")
  })

  it("draws nothing for a preset that does not exist", () => {
    const { container } = renderFacts("nobody-ships-this")
    expect(container).toBeEmptyDOMElement()
  })
})

describe("the wording", () => {
  const surfaces = ["picker", "cli", "subtask", "sandbox", "history"] as const

  it.each([
    ["en", en.externalAgent],
    ["zh-CN", zh.externalAgent],
  ])("covers every answer the matrix gives in %s", (_locale, messages) => {
    const support = messages.support as unknown as Record<string, Record<string, string>>
    const resume = messages.runtimes.resume as Record<string, string>
    for (const row of buildPresetSupportMatrix()) {
      expect(support.place[row.place]).toBeTruthy()
      for (const surface of surfaces) {
        expect([surface, row[surface].reason, support[surface][row[surface].reason]]).toEqual([
          surface,
          row[surface].reason,
          expect.any(String),
        ])
      }
      if (row.resume) expect(resume[row.resume]).toBeTruthy()
    }
  })
})
