"use client"

/**
 * Turn a plugin-lifecycle failure into a sentence the user can read.
 *
 * The manager throws English `Error`s (`lib/plugin/core/manager.ts`), and every
 * surface that toasted one printed `error.message` verbatim: a zh-CN user saw
 * `Cannot stop plugin "a": required by "b"` with no translation and no hint of
 * what to do. The messages have stable shapes, so they are classified here and
 * rendered from `plugins.errors.codes.*`. Anything unrecognised falls through
 * to the raw message rather than a generic "something went wrong", because the
 * raw text is still the most specific thing we have.
 *
 * The classifier matches the manager's CURRENT wording. A reworded manager
 * error degrades to the raw message, never to a wrong translation.
 */

import { useCallback } from "react"
import { useTranslations } from "next-intl"

import { isMirroredPluginClient } from "@/lib/plugin/core/mirrored-client"
import { PYTHON_DEPENDENCIES_NOT_READY_PATTERN } from "@/lib/plugin/python/dependencies-not-ready"

export type PluginErrorCode =
  | "dependencyInUse"
  | "dependencyMissing"
  | "pythonDisabled"
  | "pythonDependenciesNotReady"
  | "intentDisabled"
  | "dirtyRuntime"
  | "frontendTrust"
  | "vscodeTrust"
  | "notFound"
  | "managerNotReady"
  | "incompatible"
  | "signature"
  | "invalidManifest"
  | "hostNoHost"
  | "hostOffline"
  | "hostTooOld"
  | "hostNotAllowed"
  | "hostRestartRequired"
  | "dataVersionAhead"
  | "dataSnapshotDeclined"
  | "dataRestoreUnconfirmed"
  | "authProviderConflict"

export interface ClassifiedPluginError {
  code: PluginErrorCode | null
  /** The original message, always kept for "details" surfaces and logs. */
  message: string
  /** Interpolation values for the localized message. */
  values: Record<string, string>
}

function unquoteList(raw: string): string {
  return raw
    .split(",")
    .map((part) => part.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean)
    .join(", ")
}

const PATTERNS: ReadonlyArray<{
  code: PluginErrorCode
  test: RegExp
  values?: (match: RegExpMatchArray) => Record<string, string>
}> = [
  {
    code: "dependencyInUse",
    test: /^Cannot stop plugin "[^"]+": required by (.+)$/,
    values: (m) => ({ dependents: unquoteList(m[1] ?? "") }),
  },
  {
    code: "dependencyMissing",
    test: /^Cannot enable plugin "[^"]+": unmet required dependencies — (.+)$/,
    values: (m) => ({ dependencies: m[1] ?? "" }),
  },
  { code: "pythonDisabled", test: /the Python runtime is disabled in this profile/ },
  {
    // `PythonDependenciesNotReadyError`; its module owns the pattern. ICU
    // select keys cannot hold a hyphen, so the state is camel-cased
    // (`needs-uv` → `needsUv`).
    code: "pythonDependenciesNotReady",
    test: PYTHON_DEPENDENCIES_NOT_READY_PATTERN,
    values: (m) => ({
      state: (m[2] ?? "").replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase()),
    }),
  },
  { code: "intentDisabled", test: /^Plugin "[^"]+" is explicitly disabled$/ },
  {
    code: "dirtyRuntime",
    test: /has unconfirmed runtime resources|has unresolved runtime resources/,
  },
  { code: "frontendTrust", test: /runs un-sandboxed JavaScript in the renderer/ },
  { code: "vscodeTrust", test: /no Open VSX signature vouches for it/ },
  { code: "notFound", test: /^Plugin not found: / },
  { code: "managerNotReady", test: /^Plugin manager not initialized/ },
  {
    code: "incompatible",
    test: /^Incompatible plugin|^The plugin is incompatible with this host/,
  },
  { code: "signature", test: /^Signature verification failed/ },
  { code: "invalidManifest", test: /^Invalid plugin manifest/ },
  // `PairedHostPackageError` (lib/plugin/lifecycle/paired-host-packages.ts).
  { code: "hostNoHost", test: /^The plugin cannot be changed from this device: noHost$/ },
  { code: "hostOffline", test: /^The plugin cannot be changed from this device: hostOffline$/ },
  { code: "hostTooOld", test: /^The plugin cannot be changed from this device: hostTooOld$/ },
  { code: "hostNotAllowed", test: /^The plugin cannot be changed from this device: notAllowed$/ },
  // A paired Host's answer (lib/plugin/lifecycle/host-package-change.ts).
  { code: "hostRestartRequired", test: /^plugin_restart_required: / },
  {
    // `PluginDataVersionError` (lib/plugin/dexie/migration-runner.ts).
    code: "dataVersionAhead",
    test: /^Plugin "[^"]+" data was migrated to v(\d+); update to v\d+ or later, or clear plugin data before activating v(\d+)$/,
    values: (m) => ({ applied: m[1] ?? "", current: m[2] ?? "" }),
  },
  {
    // `PluginDataSnapshotDeclinedError` (lib/plugin/dexie/migration-runner.ts).
    code: "dataSnapshotDeclined",
    test: /^Plugin "[^"]+" upgrade cancelled: its data was left at v(\d+) because a snapshot before migrating it to v(\d+) would not fit in storage$/,
    values: (m) => ({ from: m[1] ?? "", to: m[2] ?? "" }),
  },
  {
    // `PluginDataRestoreUnconfirmedError` (lib/plugin/dexie/data-rollback.ts).
    code: "dataRestoreUnconfirmed",
    test: /^Rolling back plugin "[^"]+" restores its data from snapshot \S+ and discards what it saved since; confirm that first$/,
  },
  {
    // lib/plugin/auth/auth-provider-registry.ts ownership guard.
    code: "authProviderConflict",
    test: /^Auth provider "([^"]+)" is owned by another plugin/,
    values: (m) => ({ provider: m[1] ?? "" }),
  },
]

/**
 * The store keeps `String(error)`, so persisted messages carry the class name
 * (`Error: …`, `PluginDataVersionError: …`). Patterns match the bare message.
 */
function stripErrorName(message: string): string {
  return message.replace(/^(?:[A-Z][A-Za-z]*)?Error: /, "")
}

/** Error classes this layer raises itself carry their code directly. */
function ownCode(error: unknown): PluginErrorCode | null {
  if (error && typeof error === "object" && "pluginErrorCode" in error) {
    const code = (error as { pluginErrorCode?: unknown }).pluginErrorCode
    if (typeof code === "string") return code as PluginErrorCode
  }
  return null
}

export function classifyPluginError(error: unknown): ClassifiedPluginError {
  const message = error instanceof Error ? error.message : String(error ?? "")
  const own = ownCode(error)
  if (own) return { code: own, message, values: {} }
  const bare = stripErrorName(message)
  for (const pattern of PATTERNS) {
    const match = bare.match(pattern.test)
    if (match) return { code: pattern.code, message, values: pattern.values?.(match) ?? {} }
  }
  return { code: null, message, values: {} }
}

/**
 * `(error) => localized sentence`. Accepts an `Error`, a message string (what
 * `setPluginEnabledForHost` returns), or anything else a catch block can hold.
 */
export function usePluginErrorMessage(): (error: unknown) => string {
  const t = useTranslations("plugins.errors.codes")
  return useCallback(
    (error: unknown) => {
      const classified = classifyPluginError(error)
      if (classified.code === null) return classified.message
      // The Permissions section trusts a plugin on this device's own Host only.
      if (classified.code === "frontendTrust" && isMirroredPluginClient())
        return t("hostFrontendTrust")
      return t(classified.code, classified.values)
    },
    [t]
  )
}
