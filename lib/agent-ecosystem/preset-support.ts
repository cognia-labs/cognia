/**
 * Where a preset can be used, and why it cannot be used elsewhere.
 *
 * The settings picker, the CLI, sub-tasks, the sandbox image and session
 * import each decide this for themselves. This file asks each of them and adds
 * a reason code to the answer. It keeps no list of its own, so it cannot say
 * something the place itself does not do.
 *
 * An answer nobody has given is `unknown`. It is never shown as supported.
 */

import type { AgentResumeSemantics } from "@cognia/agent-contracts/semantics"

import BUNDLE from "@/deploy/bundle/agent-versions.json"
import { findRuntimeByPresetId } from "@/lib/ai/agent/external/config/install-catalog"
import {
  BUILTIN_EXECUTABLE_PRESET_IDS,
  cliBackendRefusal,
  getAvailablePresets,
  getDynamicPresetEntry,
  getPresetConfig,
  getRunnablePresets,
  type ExternalAgentPresetConfig,
} from "@/lib/ai/agent/external/config/presets"

import { findEcosystemByRuntimeId } from "./catalog"
import { resumeSemanticsForPreset } from "./runtime-link"

/** Where the agent's own program runs. */
export type PresetPlace =
  /** A program the user installed, started on the computer running Cognia. */
  | "host"
  /** The same, with an engine Cognia installs and checks. */
  | "managed"
  /** A service found on that computer, or at an address the user gives. */
  | "service"
  /** A server the user runs. */
  | "remote"
  | "unknown"

export type PresetPickReason = "offered" | "experimental"
export type PresetCliReason = PresetPickReason | "no-launch"
export type PresetSubtaskReason =
  | PresetPickReason
  /** Cognia prepares the engine first; a sub-task starts a named command. */
  | "managed-engine"
  /** There is no program to start, only a service to connect to. */
  | "service"
  /** A plugin's preset is used through the agents that plugin defines. */
  | "plugin-preset"
/** Mirrors `UNAVAILABLE_REASONS` in `scripts/build/bundle-agent-versions.mjs`. */
export type PresetSandboxReason =
  | "bundled"
  | "user-installed"
  | "no-checksum"
  | "no-linux-release"
  | "command-conflict"
  | "host-managed"
  | "remote"
  | "not-recorded"
export type PresetHistoryReason =
  /** Its sessions import, and its package says they can be continued. */
  | "resumes"
  /** Its sessions import; only a connected agent can say if they continue. */
  | "negotiated"
  | "replay-only"
  | "no-resume"
  | "no-importer"
  | "experimental"
  | "not-recorded"

export interface PresetVerdict<Reason extends string> {
  state: "yes" | "no" | "unknown"
  reason: Reason
}

export interface PresetSandboxVerdict extends PresetVerdict<PresetSandboxReason> {
  /** The version the image carries, when it is bundled. */
  version?: string
  /** Whether that version is one Cognia has tested. */
  tested?: boolean
  /** The C libraries it is built for; musl is what Alpine images use. */
  libc?: readonly string[]
}

export interface PresetSupport {
  presetId: string
  place: PresetPlace
  /** Undefined when Cognia has no record of the engine. */
  platforms?: readonly string[]
  picker: PresetVerdict<PresetPickReason>
  cli: PresetVerdict<PresetCliReason>
  subtask: PresetVerdict<PresetSubtaskReason>
  sandbox: PresetSandboxVerdict
  history: PresetVerdict<PresetHistoryReason>
  /** Continuing its own closed session; undefined until the agent connects. */
  resume?: AgentResumeSemantics
  /** Versions Cognia has tested. Empty is an answer: none was. */
  testedVersions: readonly string[]
  supportedRange?: string
}

interface BundleRow {
  id: string
  version?: string
  libc?: string[]
  reason?: string
}

const BUNDLE_ROWS: ReadonlyMap<string, BundleRow> = new Map(
  (BUNDLE.runtimes as BundleRow[]).map((row) => [row.id, row] as const)
)

function verdict<Reason extends string>(
  state: PresetVerdict<Reason>["state"],
  reason: Reason
): PresetVerdict<Reason> {
  return { state, reason }
}

function placeOf(preset: ExternalAgentPresetConfig): PresetPlace {
  if (preset.metadata?.requiresManagedRuntime === true) return "managed"
  if (preset.process?.command) return "host"
  if (preset.metadata?.localServiceDiscovery === true) return "service"
  return preset.network?.endpoint ? "remote" : "unknown"
}

function subtaskVerdict(
  presetId: string,
  preset: ExternalAgentPresetConfig,
  runnable: boolean
): PresetVerdict<PresetSubtaskReason> {
  if ((BUILTIN_EXECUTABLE_PRESET_IDS as readonly string[]).includes(presetId)) {
    return verdict("yes", "offered")
  }
  if (!runnable) return verdict("no", "experimental")
  if (getDynamicPresetEntry(presetId)) return verdict("no", "plugin-preset")
  return verdict(
    "no",
    preset.metadata?.requiresManagedRuntime === true ? "managed-engine" : "service"
  )
}

function sandboxVerdict(
  runtimeId: string | undefined,
  testedVersions: readonly string[]
): PresetSandboxVerdict {
  const row = runtimeId ? BUNDLE_ROWS.get(runtimeId) : undefined
  if (!row) return verdict("unknown", "not-recorded")
  if (row.version) {
    return {
      ...verdict("yes", "bundled"),
      version: row.version,
      tested: testedVersions.includes(row.version),
      libc: row.libc ?? [],
    }
  }
  return verdict("no", row.reason as PresetSandboxReason)
}

function historyVerdict(
  runtimeId: string | undefined,
  resume: AgentResumeSemantics | undefined,
  runnable: boolean
): PresetVerdict<PresetHistoryReason> {
  if (!runtimeId) return verdict("unknown", "not-recorded")
  if (!findEcosystemByRuntimeId(runtimeId)?.sessionSourceIds.length) {
    return verdict("no", "no-importer")
  }
  if (!runnable) return verdict("no", "experimental")
  switch (resume) {
    case "native":
    case "relaunch-with-session":
      return verdict("yes", "resumes")
    case "history-replay":
      return verdict("no", "replay-only")
    case "unsupported":
      return verdict("no", "no-resume")
    case undefined:
      return verdict("unknown", "negotiated")
  }
}

/** Everything Cognia knows about one preset, or null when there is none. */
export function presetSupport(presetId: string): PresetSupport | null {
  const preset = getPresetConfig(presetId)
  if (!preset) return null
  // A plugin can replace a built-in preset under the same id. What the catalog
  // records about that id then describes another program.
  const runtime = getDynamicPresetEntry(presetId) ? undefined : findRuntimeByPresetId(presetId)
  const resume = runtime ? resumeSemanticsForPreset(presetId) : undefined
  const runnable = getRunnablePresets().includes(presetId)
  const refusal = cliBackendRefusal(preset)
  const testedVersions = runtime?.certifiedVersions ?? []
  return {
    presetId,
    place: placeOf(preset),
    ...(runtime ? { platforms: runtime.platforms } : {}),
    picker: runnable ? verdict("yes", "offered") : verdict("no", "experimental"),
    cli: refusal ? verdict("no", refusal) : verdict("yes", "offered"),
    subtask: subtaskVerdict(presetId, preset, runnable),
    sandbox: sandboxVerdict(runtime?.runtimeId, testedVersions),
    history: historyVerdict(runtime?.runtimeId, resume, runnable),
    ...(resume ? { resume } : {}),
    testedVersions,
    ...(runtime?.supportedRange ? { supportedRange: runtime.supportedRange } : {}),
  }
}

/** One row per preset, in catalog order. */
export function buildPresetSupportMatrix(): PresetSupport[] {
  return getAvailablePresets().flatMap((id) => presetSupport(id) ?? [])
}
