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
} from "@cognia/plugin-contract/types/project-environment"

import { isValidImageDigest } from "./image-reference"

export const SANDBOX_LIFECYCLE_KINDS = [
  "persistent",
  "ephemeral",
] as const satisfies readonly SandboxLifecycleKind[]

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
    "localContainer",
    "hostProcess",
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
  } else {
    add("source.kind", "must be auto or catalog")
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

  if (selection.target !== undefined) {
    const target = selection.target
    if (!isRecord(target)) {
      add("target", "must be an object")
    } else if (target.kind === "auto" || target.kind === "local") {
      if (Object.keys(target).length !== 1) add("target", `${target.kind} takes no other fields`)
    } else if (target.kind === "provider") {
      if (typeof target.providerId !== "string" || !isValidSandboxProviderId(target.providerId))
        add("target.providerId", "must be a provider id")
      if (Object.keys(target).some((key) => key !== "kind" && key !== "providerId"))
        add("target", "provider takes only providerId")
    } else {
      add("target.kind", "must be auto, local or provider")
    }
  }

  for (const flag of ["localContainer", "hostProcess"] as const) {
    if (selection[flag] !== undefined && typeof selection[flag] !== "boolean")
      add(flag, "must be a boolean")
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

/** The two places a project can say its work must be isolated. */
export interface IsolationInput {
  runtime?: ProjectRuntimeSelection | undefined
  policy?: ProjectEnvironmentPolicy | undefined
}

/**
 * Whether an infrastructure fault must refuse this run instead of falling
 * back.
 *
 * Two independent ways to say it, and either is enough:
 *
 * - `runtime.isolationMinimum` — the project named a tier. Falling back to the
 *   unsandboxed path would run at no tier at all.
 * - `policy.requireSandbox` — the project's execution policy (ADR-0144) says
 *   its work must be sandboxed, which predates runtime environments and still
 *   means what it says.
 *
 * The Host adds its own half: a multi-tenant baseline refuses a fallback
 * whatever the client asked for, because falling back there would run
 * untrusted code in the server container beside another tenant's data.
 */
export function isolationMandatory(input: IsolationInput): boolean {
  return input.runtime?.isolationMinimum != null || input.policy?.requireSandbox === true
}

/**
 * Whether a project both opts its always-on Host work out to host processes
 * and requires that work to be isolated. A host process runs at no isolation
 * tier, so no placement satisfies both: saving refuses the pair, and an
 * always-on Host never takes the host path for a row that already holds it.
 *
 * Not part of {@link runtimeSelectionProblems}: a desktop ignores
 * `hostProcess`, so there the same row still resolves to a sandbox.
 */
export function hostProcessConflictsWithIsolation(input: IsolationInput): boolean {
  return input.runtime?.hostProcess === true && isolationMandatory(input)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
