import BUNDLE from "@/deploy/bundle/agent-versions.json"
import { findRuntimeByPresetId } from "@/lib/ai/agent/external/config/install-catalog"
import {
  __resetDynamicPresetsForTesting,
  BUILTIN_EXECUTABLE_PRESET_IDS,
  getAvailablePresets,
  getPresetConfig,
  getRunnablePresets,
  registerPreset,
  type ExternalAgentPresetConfig,
} from "@/lib/ai/agent/external/config/presets"
import { buildExternalSessionSupportMatrix } from "@/lib/session-import/support-matrix"

import { buildPresetSupportMatrix, presetSupport, type PresetSupport } from "./preset-support"

jest.mock("@/lib/native/external-agent", () => ({
  checkExternalAgentCommandExists: jest.fn(async () => false),
}))

const matrix = buildPresetSupportMatrix()

function support(presetId: string): PresetSupport {
  const row = presetSupport(presetId)
  if (!row) throw new Error(`no preset ${presetId}`)
  return row
}

const pluginPreset: ExternalAgentPresetConfig = {
  name: "Plugin agent",
  description: "Contributed by a plugin",
  protocol: "acp",
  transport: "stdio",
  process: { command: "plugin-agent", args: [] },
  supportTier: "executable",
  defaultPermissionMode: "default",
  tags: [],
}

afterEach(() => __resetDynamicPresetsForTesting())

describe("buildPresetSupportMatrix", () => {
  it("has one row for every preset the picker lists", () => {
    expect(matrix.map((row) => row.presetId)).toEqual(getAvailablePresets())
    expect(presetSupport("custom")).toBeNull()
    expect(presetSupport("nobody-ships-this")).toBeNull()
  })

  it("says yes in the picker and in sub-tasks exactly where each of them does", () => {
    const yes = (surface: "picker" | "subtask") =>
      matrix.filter((row) => row[surface].state === "yes").map((row) => row.presetId)
    expect(yes("picker")).toEqual(getRunnablePresets())
    expect(yes("subtask").sort()).toEqual([...BUILTIN_EXECUTABLE_PRESET_IDS].sort())
  })

  it("agrees with session import about which presets may continue an imported session", () => {
    const candidates = buildExternalSessionSupportMatrix().importSources.flatMap(
      (source) => source.presetIds
    )
    expect(
      matrix
        .filter((row) => row.history.state !== "no")
        .map((row) => row.presetId)
        .sort()
    ).toEqual(candidates.sort())
  })

  it("says the sandbox image has an agent exactly when the image pins one", () => {
    const pinned = new Map(
      (BUNDLE.runtimes as { id: string; version?: string }[]).map((row) => [row.id, row.version])
    )
    for (const row of matrix) {
      const version = pinned.get(findRuntimeByPresetId(row.presetId)!.runtimeId)
      expect([row.presetId, row.sandbox.state, row.sandbox.version]).toEqual([
        row.presetId,
        version ? "yes" : "no",
        version,
      ])
    }
  })

  it("knows where every built-in preset runs", () => {
    for (const row of matrix) {
      const { ownership, platforms } = findRuntimeByPresetId(row.presetId)!
      const expected = {
        system: ["host"],
        managed: ["managed"],
        remote: ["service", "remote"],
      }[ownership]
      expect(expected).toContain(row.place)
      expect(row.platforms).toEqual(platforms)
    }
  })
})

describe("presetSupport", () => {
  it("explains each refusal of a preset that is documented only", () => {
    expect(support("opencode-remote")).toMatchObject({
      place: "remote",
      picker: { state: "no", reason: "experimental" },
      cli: { state: "no", reason: "experimental" },
      subtask: { state: "no", reason: "experimental" },
      sandbox: { state: "no", reason: "remote" },
      history: { state: "no", reason: "experimental" },
    })
  })

  it("separates a service and a managed engine, which sub-tasks refuse for different reasons", () => {
    expect(support("opencode-v2-service")).toMatchObject({
      place: "service",
      cli: { state: "yes", reason: "offered" },
      subtask: { state: "no", reason: "service" },
    })
    expect(support("deepseek-harness-acp")).toMatchObject({
      place: "managed",
      cli: { state: "yes", reason: "offered" },
      subtask: { state: "no", reason: "managed-engine" },
      sandbox: { state: "no", reason: "host-managed" },
    })
  })

  it("never turns a missing statement into support", () => {
    // Its sessions import, but no package states how the ACP agent resumes.
    const claude = support("claude-code")
    expect(claude.history).toEqual({ state: "unknown", reason: "negotiated" })
    expect(claude).not.toHaveProperty("resume")
    expect(claude.testedVersions).toEqual([])
  })

  it("tells an agent that replays history from one that continues it", () => {
    expect(support("codex-app-server")).toMatchObject({
      history: { state: "yes", reason: "resumes" },
      resume: "native",
    })
    expect(support("aider")).toMatchObject({
      history: { state: "no", reason: "replay-only" },
      resume: "history-replay",
    })
    expect(support("kiro").history).toEqual({ state: "no", reason: "no-importer" })
  })

  it("does not call the sandbox's version tested unless that version was", () => {
    const { sandbox, testedVersions } = support("codex-app-server")
    expect(testedVersions.length).toBeGreaterThan(0)
    expect(sandbox.tested).toBe(testedVersions.includes(sandbox.version!))
    expect(support("droid").sandbox).toMatchObject({ tested: false, libc: ["glibc"] })
  })
})

describe("a plugin's preset", () => {
  it("is unknown wherever Cognia keeps no record of the engine", () => {
    registerPreset("plugin-agent", pluginPreset, { pluginId: "some.plugin" })
    expect(support("plugin-agent")).toEqual({
      presetId: "plugin-agent",
      place: "host",
      picker: { state: "yes", reason: "offered" },
      cli: { state: "yes", reason: "offered" },
      subtask: { state: "no", reason: "plugin-preset" },
      sandbox: { state: "unknown", reason: "not-recorded" },
      history: { state: "unknown", reason: "not-recorded" },
      testedVersions: [],
    })
  })

  it("does not inherit what the catalog says about the built-in preset it replaces", () => {
    registerPreset("goose", pluginPreset, { pluginId: "some.plugin" })
    expect(support("goose")).toMatchObject({
      sandbox: { state: "unknown", reason: "not-recorded" },
      history: { state: "unknown", reason: "not-recorded" },
      testedVersions: [],
    })
    __resetDynamicPresetsForTesting()
    expect(support("goose").testedVersions).not.toEqual([])
  })

  it("has no known place, and nothing for the CLI to run, without a command or an address", () => {
    registerPreset(
      "plugin-agent",
      { ...pluginPreset, process: undefined },
      { pluginId: "some.plugin" }
    )
    expect(getPresetConfig("plugin-agent")).not.toBeNull()
    expect(support("plugin-agent")).toMatchObject({
      place: "unknown",
      cli: { state: "no", reason: "no-launch" },
    })
  })
})
