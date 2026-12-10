import { compare, minVersion, satisfies, valid, validRange } from "semver"
import type { PluginManifest } from "../../../types/plugin"

export type CompatibilitySeverity = "error" | "warning"

export interface CompatibilityDiagnostic {
  severity: CompatibilitySeverity
  code: string
  field: string
  message: string
  hint?: string
  expected?: string
  actual?: string
}

export interface CompatibilityRuntime {
  cogniaVersion: string
  nodeVersion?: string
  pythonVersion?: string
}

export interface CompatibilityEvaluation {
  compatible: boolean
  diagnostics: CompatibilityDiagnostic[]
}

function normalizeVersion(version: string): string | null {
  return valid(version.trim())
}

function satisfiesEngineRange(version: string, range: string): boolean {
  const normalizedVersion = normalizeVersion(version)
  if (!normalizedVersion) return false

  const normalizedRange = range.trim()
  if (!normalizedRange) return true

  const effectiveRange = normalizedRange === "latest" ? "*" : normalizedRange
  if (validRange(effectiveRange) === null) return false
  return satisfies(normalizedVersion, effectiveRange)
}

function extractMinimumVersion(range: string): string | null {
  const normalized = range.trim()
  if (!normalized) return null
  const effectiveRange = normalized === "latest" ? "*" : normalized
  if (validRange(effectiveRange) === null) return null
  return minVersion(effectiveRange)?.version ?? null
}

function isBuiltinPlugin(manifest: PluginManifest): boolean {
  return manifest.id.startsWith("cognia-")
}

function buildBuiltinAlignmentHint(runtime: CompatibilityRuntime): string {
  return `Built-in plugins should align plugin.json \`engines.cognia\` and \`minAppVersion\` to the host baseline ${runtime.cogniaVersion}.`
}

function pushDiagnostic(
  diagnostics: CompatibilityDiagnostic[],
  diagnostic: CompatibilityDiagnostic
): void {
  diagnostics.push(diagnostic)
}

export function evaluatePluginCompatibility(
  manifest: PluginManifest,
  runtime: CompatibilityRuntime
): CompatibilityEvaluation {
  const diagnostics: CompatibilityDiagnostic[] = []
  const engines = manifest.engines || {}
  const minAppVersion = manifest.minAppVersion
  const builtinPlugin = isBuiltinPlugin(manifest)
  const normalizedRuntimeVersion = normalizeVersion(runtime.cogniaVersion)

  if (!engines.cognia) {
    pushDiagnostic(diagnostics, {
      severity: "warning",
      code: "compat.cognia_engine_missing",
      field: "engines.cognia",
      message: "Missing host compatibility declaration for Cognia.",
      hint: builtinPlugin
        ? `Add \`engines.cognia\` to plugin.json (example: \">=${runtime.cogniaVersion}\"). ${buildBuiltinAlignmentHint(runtime)}`
        : 'Add `engines.cognia` to plugin.json (example: ">=0.1.0").',
    })
  } else if (!satisfiesEngineRange(runtime.cogniaVersion, engines.cognia)) {
    pushDiagnostic(diagnostics, {
      severity: "error",
      code: "compat.cognia_engine_mismatch",
      field: "engines.cognia",
      message: "Plugin host version is incompatible with engines.cognia requirement.",
      expected: engines.cognia,
      actual: runtime.cogniaVersion,
      hint: builtinPlugin
        ? `Upgrade Cognia host or align the built-in plugin manifest to the current host version ${runtime.cogniaVersion}. ${buildBuiltinAlignmentHint(runtime)}`
        : "Upgrade Cognia host or adjust plugin engines.cognia range.",
    })
  }

  if (minAppVersion) {
    const normalizedMinAppVersion = normalizeVersion(minAppVersion)
    if (!normalizedMinAppVersion) {
      pushDiagnostic(diagnostics, {
        severity: "error",
        code: "compat.min_app_version_invalid",
        field: "minAppVersion",
        message: "Plugin minAppVersion is not a valid semver value.",
        expected: "semver (for example 0.1.0)",
        actual: minAppVersion,
        hint: "Update plugin.json minAppVersion to a valid semver string.",
      })
    } else if (
      normalizedRuntimeVersion &&
      compare(normalizedRuntimeVersion, normalizedMinAppVersion) < 0
    ) {
      pushDiagnostic(diagnostics, {
        severity: "error",
        code: "compat.min_app_version_mismatch",
        field: "minAppVersion",
        message: "Plugin host version is below the declared minAppVersion requirement.",
        expected: minAppVersion,
        actual: runtime.cogniaVersion,
        hint: builtinPlugin
          ? `Lower minAppVersion or ship the built-in plugin with a host version at least ${minAppVersion}. ${buildBuiltinAlignmentHint(runtime)}`
          : "Upgrade Cognia host or lower plugin minAppVersion.",
      })
    }
  } else if (builtinPlugin) {
    pushDiagnostic(diagnostics, {
      severity: "warning",
      code: "compat.builtin_min_app_version_missing",
      field: "minAppVersion",
      message: "Built-in plugin is missing minAppVersion.",
      hint: `Add \`minAppVersion\` to plugin.json and align it with \`engines.cognia\`. ${buildBuiltinAlignmentHint(runtime)}`,
    })
  }

  if (builtinPlugin && engines.cognia && minAppVersion) {
    const minimumFromEngine = extractMinimumVersion(engines.cognia)
    const normalizedMinAppVersion = normalizeVersion(minAppVersion)
    if (
      minimumFromEngine &&
      normalizedMinAppVersion &&
      compare(normalizedMinAppVersion, minimumFromEngine) !== 0
    ) {
      pushDiagnostic(diagnostics, {
        severity: "error",
        code: "compat.builtin_version_alignment_mismatch",
        field: "minAppVersion",
        message: "Built-in plugin engines.cognia minimum does not align with minAppVersion.",
        expected: engines.cognia,
        actual: minAppVersion,
        hint: `Align both fields to the same minimum supported host version. ${buildBuiltinAlignmentHint(runtime)}`,
      })
    }
  }

  if (
    engines.node &&
    runtime.nodeVersion &&
    !satisfiesEngineRange(runtime.nodeVersion, engines.node)
  ) {
    pushDiagnostic(diagnostics, {
      severity: "error",
      code: "compat.node_engine_mismatch",
      field: "engines.node",
      message: "Node runtime does not satisfy engines.node requirement.",
      expected: engines.node,
      actual: runtime.nodeVersion,
      hint: "Use a compatible Node.js runtime or update plugin engines.node.",
    })
  }

  const requiresPythonRuntime = manifest.type === "python" || manifest.type === "hybrid"
  if (requiresPythonRuntime && !runtime.pythonVersion) {
    pushDiagnostic(diagnostics, {
      severity: "error",
      code: "compat.python_runtime_unavailable",
      field: "engines.python",
      message: "Python plugin requires python runtime information but none is available.",
      hint: "Enable Python runtime in host settings or run in an environment with Python support.",
    })
  } else if (requiresPythonRuntime && engines.python && runtime.pythonVersion) {
    if (!satisfiesEngineRange(runtime.pythonVersion, engines.python)) {
      pushDiagnostic(diagnostics, {
        severity: "error",
        code: "compat.python_engine_mismatch",
        field: "engines.python",
        message: "Python runtime does not satisfy engines.python requirement.",
        expected: engines.python,
        actual: runtime.pythonVersion,
        hint: "Install a compatible Python version or update plugin engines.python range.",
      })
    }
  }

  return {
    compatible: diagnostics.every((item) => item.severity !== "error"),
    diagnostics,
  }
}
