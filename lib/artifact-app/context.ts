/**
 * What the agent is told about installed Artifact Apps (ADR-0261 §10).
 *
 * When the run's conversation holds an Artifact that is installed as an app,
 * the agent learns that, and the names and value TYPES of the keys the app
 * has saved — never the values. A revision that renames a key or changes a
 * value's shape would leave the app unable to read its own data after the
 * person publishes it; this is what lets the agent avoid that.
 *
 * Key names are still the person's data, so the section passes the PII gate.
 */
import type { ContextContribution } from "@/lib/modules/manifest-types"
import type { StorageEntry, StorageJson } from "@/lib/artifacts/runtime/storage-protocol"
import { useArtifactStore } from "@/stores/artifact/artifact-store"
import { readAppDataEntries } from "./data"
import { currentInstalls, refreshInstalls } from "./installs"

/** At most this many apps and keys per app are described. */
const MAX_APPS = 8
const MAX_KEYS = 40
const MAX_SHAPE_DEPTH = 3

/** A value's type, for example `array<{done: boolean, text: string}>`. */
export function describeShape(value: StorageJson, depth = 0): string {
  if (value === null) return "null"
  if (Array.isArray(value)) {
    if (value.length === 0) return "array"
    if (depth >= MAX_SHAPE_DEPTH) return "array<…>"
    const kinds = [...new Set(value.slice(0, 20).map((item) => describeShape(item, depth + 1)))]
    return `array<${kinds.slice(0, 3).join(" | ")}>`
  }
  if (typeof value === "object") {
    const keys = Object.keys(value).sort()
    if (keys.length === 0) return "{}"
    if (depth >= MAX_SHAPE_DEPTH) return "{…}"
    const fields = keys.slice(0, 12).map((key) => `${key}: ${describeShape(value[key], depth + 1)}`)
    if (keys.length > 12) fields.push("…")
    return `{${fields.join(", ")}}`
  }
  return typeof value
}

/** The saved-keys line for one app. Strings `localStorage` wrote are JSON-parsed first. */
export function describeEntries(entries: readonly StorageEntry[]): string {
  if (entries.length === 0) return "nothing saved yet"
  const lines = entries.slice(0, MAX_KEYS).map(([key, value]) => {
    let shape = describeShape(value)
    if (typeof value === "string") {
      try {
        const parsed: unknown = JSON.parse(value)
        if (parsed !== null && typeof parsed === "object") {
          shape = `string holding JSON ${describeShape(parsed as StorageJson)}`
        }
      } catch {
        // A plain string.
      }
    }
    return `${JSON.stringify(key)}: ${shape}`
  })
  if (entries.length > MAX_KEYS) lines.push(`… and ${entries.length - MAX_KEYS} more keys`)
  return lines.join("; ")
}

export const contributions: readonly ContextContribution[] = [
  {
    id: "installed",
    cache: "turn",
    pii: "gate",
    deadlineMs: 1500,
    async produce(ctx) {
      const sessionId = ctx.session?.id
      if (!sessionId) return null
      let installs = currentInstalls()
      if (installs === null) {
        await refreshInstalls()
        installs = currentInstalls()
      }
      if (!installs?.length) return null
      const artifacts = useArtifactStore.getState().artifacts
      const here = installs
        .filter(
          (install) => (artifacts[install.artifactId]?.sessionId ?? install.sessionId) === sessionId
        )
        .slice(0, MAX_APPS)
      if (here.length === 0) return null
      const lines: string[] = []
      for (const install of here) {
        const entries = await readAppDataEntries(install.artifactId)
        const title = artifacts[install.artifactId]?.title ?? install.displayName
        lines.push(
          `- ${JSON.stringify(title)} (artifactId ${install.artifactId}): saved keys — ${describeEntries(entries)}`
        )
      }
      return {
        text: [
          "<artifact_apps>",
          "These artifacts are installed as Artifact Apps on this device. A revision you make runs only after the user publishes it, and the app keeps its saved data across revisions: keep reading the keys and value shapes listed here, or migrate them in code.",
          ...lines,
          "</artifact_apps>",
        ].join("\n"),
        sources: here.map((install) => install.artifactId),
      }
    },
  },
]
