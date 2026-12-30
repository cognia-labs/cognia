/**
 * Structural checks for a project's runtime selection (ADR-0182).
 *
 * The identifier grammars mirror `crates/cognia-environment/src/spec.rs`
 * (`is_valid_catalog_id`, `is_valid_slug`) so a selection that saves here can
 * become a spec admission does not refuse for its shape. Whether the ids name
 * something the deployment offers is the resolver's question, not this one's:
 * a catalog changes after a selection is saved.
 */

import {
  ENVIRONMENT_SPEC_LIMITS,
  ISOLATION_TIERS,
  type SandboxLifecycleKind,
} from "@cognia/plugin-contract/types/sandbox/environment-spec"
import type {
  ProjectEnvironmentPolicy,
  ProjectRuntimeSelection,
  RunTarget,
  SandboxTarget,
} from "@cognia/plugin-contract/types/project-environment"

import { isDevcontainerPath } from "./environment-declaration"
import { isValidImageDigest } from "./image-reference"

export const SANDBOX_LIFECYCLE_KINDS = [
  "persistent",
  "ephemeral",
] as const satisfies readonly SandboxLifecycleKind[]

/** The run targets that name nothing beside themselves. */
const PLAIN_TARGETS = ["follow", "auto", "local", "process"] as const satisfies readonly Exclude<
  RunTarget["kind"],
  "provider"
>[]

/** `[a-z0-9][a-z0-9._-]{0,63}` — `spec.rs::is_valid_catalog_id`. */
export function isValidCatalogEntryId(value: string): boolean {
  return /^[a-z0-9][a-z0-9._-]{0,63}$/.test(value)
}

/** `[a-z0-9][a-z0-9-]{0,62}` — `spec.rs::is_valid_slug` (size classes, presets). */
export function isValidEnvironmentSlug(value: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,62}$/.test(value)
}

/**
 * `[a-z0-9][a-z0-9-]{0,31}`, never `local` — `is_provider_id` in
 * `sandbox_routing_backend.rs`. `local` is the Host's own driver, which a
 * project names with `target: { kind: "local" }`.
 */
export function isValidSandboxProviderId(value: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,31}$/.test(value) && value !== "local"
}

export interface RuntimeSelectionProblem {
  /** Dotted path under `runtime`. */
  field: string
  reason: string
}

/** Every structural problem in a stored selection, empty when it is well formed. */
export function runtimeSelectionProblems(selection: unknown): RuntimeSelectionProblem[] {
  const problems: RuntimeSelectionProblem[] = []
  const add = (field: string, reason: string) => problems.push({ field, reason })

  if (!isRecord(selection)) {
    add("runtime", "must be an object")
    return problems
  }
  const known = new Set<string>([
    "source",
    "sizeClassId",
    "lifecycle",
    "isolationMinimum",
    "bundlePin",
    "egressPresetIds",
    "target",
    "updatedAt",
  ])
  for (const key of Object.keys(selection)) {
    if (!known.has(key)) add(key, "is not a runtime selection field")
  }

  const source = selection.source
  if (!isRecord(source)) {
    add("source", "must be an object")
  } else if (source.kind === "auto") {
    if (Object.keys(source).length !== 1) add("source", "auto takes no other fields")
  } else if (source.kind === "catalog") {
    if (typeof source.catalogEntryId !== "string" || !isValidCatalogEntryId(source.catalogEntryId))
      add("source.catalogEntryId", "must be a catalog entry id")
    if (Object.keys(source).some((key) => key !== "kind" && key !== "catalogEntryId"))
      add("source", "catalog takes only catalogEntryId")
  } else if (source.kind === "devcontainer") {
    if (typeof source.path !== "string" || !isDevcontainerPath(source.path))
      add("source.path", "must be the path of a Dev Container")
    if (Object.keys(source).some((key) => key !== "kind" && key !== "path"))
      add("source", "devcontainer takes only path")
  } else {
    add("source.kind", "must be auto, catalog or devcontainer")
  }

  if (
    selection.sizeClassId !== undefined &&
    (typeof selection.sizeClassId !== "string" || !isValidEnvironmentSlug(selection.sizeClassId))
  )
    add("sizeClassId", "must be a size class id")

  if (
    selection.lifecycle !== undefined &&
    !(SANDBOX_LIFECYCLE_KINDS as readonly unknown[]).includes(selection.lifecycle)
  )
    add("lifecycle", "must be persistent or ephemeral")

  if (
    selection.isolationMinimum !== undefined &&
    !(ISOLATION_TIERS as readonly unknown[]).includes(selection.isolationMinimum)
  )
    add("isolationMinimum", "must be an isolation tier")

  if (selection.bundlePin !== undefined) {
    const pin = selection.bundlePin
    if (!isRecord(pin)) {
      add("bundlePin", "must be an object")
    } else {
      if (typeof pin.digest !== "string" || !isValidImageDigest(pin.digest))
        add("bundlePin.digest", "must be a sha256 digest")
      if (
        typeof pin.releaseTag !== "string" ||
        !pin.releaseTag.trim() ||
        pin.releaseTag.length > 128
      )
        add("bundlePin.releaseTag", "must be 1-128 characters")
      if (Object.keys(pin).some((key) => key !== "digest" && key !== "releaseTag"))
        add("bundlePin", "takes only digest and releaseTag")
    }
  }

  if (selection.egressPresetIds !== undefined) {
    const ids = selection.egressPresetIds
    if (!Array.isArray(ids)) {
      add("egressPresetIds", "must be an array")
    } else {
      if (ids.length > ENVIRONMENT_SPEC_LIMITS.maxEgressPresets)
        add("egressPresetIds", `at most ${ENVIRONMENT_SPEC_LIMITS.maxEgressPresets} presets`)
      const seen = new Set<string>()
      ids.forEach((id, index) => {
        if (typeof id !== "string" || !isValidEnvironmentSlug(id)) {
          add(`egressPresetIds[${index}]`, "must be a preset id")
        } else if (seen.has(id)) {
          add(`egressPresetIds[${index}]`, "is a duplicate")
        } else {
          seen.add(id)
        }
      })
    }
  }

  const target = selection.target
  if (!isRecord(target)) {
    add("target", "must be an object")
  } else if (target.kind === "provider") {
    if (typeof target.providerId !== "string" || !isValidSandboxProviderId(target.providerId))
      add("target.providerId", "must be a provider id")
    if (Object.keys(target).some((key) => key !== "kind" && key !== "providerId"))
      add("target", "provider takes only providerId")
  } else if (!(PLAIN_TARGETS as readonly unknown[]).includes(target.kind)) {
    add("target.kind", "must be follow, auto, local, provider or process")
  } else if (Object.keys(target).length !== 1) {
    add("target", `${String(target.kind)} takes no other fields`)
  }

  if (typeof selection.updatedAt !== "number" || !Number.isFinite(selection.updatedAt))
    add("updatedAt", "must be a timestamp")

  return problems
}

/** Throws with every problem listed; the storage boundary's guard. */
export function assertRuntimeSelection(
  selection: unknown
): asserts selection is ProjectRuntimeSelection {
  const problems = runtimeSelectionProblems(selection)
  if (problems.length > 0) {
    throw new Error(
      `Project runtime selection is invalid: ${problems
        .map((problem) =>
          problem.field === "runtime"
            ? `runtime ${problem.reason}`
            : `runtime.${problem.field} ${problem.reason}`
        )
        .join("; ")}`
    )
  }
}

/** What an environment says about where its work runs. */
export interface RunPlaceInput {
  /** Absent: it follows the Host ({@link FOLLOWS_HOST}). */
  runtime?: ProjectRuntimeSelection | undefined
  policy?: ProjectEnvironmentPolicy | undefined
}

/** What a project without a selection of its own runs with. */
export const FOLLOWS_HOST: ProjectRuntimeSelection = {
  target: { kind: "follow" },
  source: { kind: "auto" },
  updatedAt: 0,
}

/**
 * Whether the project requires isolation, wherever its work runs. Either of
 * the two ways to say it is enough: a tier (`runtime.isolationMinimum`), or the
 * execution policy (ADR-0144) with `requireSandbox`.
 */
export function isolationRequired(input: RunPlaceInput): boolean {
  return input.runtime?.isolationMinimum != null || input.policy?.requireSandbox === true
}

/** What a Host decides by itself about the work it runs. */
export interface RunHost {
  /** A container is its default: nobody sits at it. */
  alwaysOn: boolean
  /** An organization shares it, so nothing runs outside a container (ADR-0272 §4.2). */
  multiTenant: boolean
}

export type RunPlace =
  /** A process of the Host. */
  | { kind: "process" }
  /**
   * A sandbox. `required`: a run it cannot start stops instead of going on as
   * a process of the Host.
   */
  | { kind: "sandbox"; target: SandboxTarget; required: boolean }
  | { kind: "refused"; code: "org_host_process_forbidden" | "host_process_isolation_conflict" }

/**
 * Where an environment's work runs on `host` (ADR-0281 §8). Every entry asks
 * here: a chat, a scheduled task, a teammate, a paired device's turn, the
 * container shell and the settings preview.
 *
 * Nothing is dropped silently. A project that asks for a Host process and also
 * requires isolation, or asks for one on a shared Host, is refused.
 */
export function decideRunPlace(input: RunPlaceInput, host: RunHost): RunPlace {
  const { target } = input.runtime ?? FOLLOWS_HOST
  const isolated = isolationRequired(input)
  if (target.kind === "process") {
    if (host.multiTenant) return { kind: "refused", code: "org_host_process_forbidden" }
    if (isolated) return { kind: "refused", code: "host_process_isolation_conflict" }
    return { kind: "process" }
  }
  if (target.kind !== "follow") return { kind: "sandbox", target, required: true }
  const required = isolated || host.multiTenant
  return required || host.alwaysOn
    ? { kind: "sandbox", target: { kind: "auto" }, required }
    : { kind: "process" }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
