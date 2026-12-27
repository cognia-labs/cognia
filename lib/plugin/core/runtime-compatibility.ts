import type {
  ExtensionCompatibilityDiagnostic,
  PluginManifest,
  PluginRuntimeCompatibilityTarget,
  PluginRuntimeProfile,
} from "@cognia/plugin-contract/types/plugin/index"
import {
  resolveAuthMethodSupport,
  resolveRuntimeSupport,
  type RuntimeSupportTarget,
} from "@/lib/external-services/runtime-support"

/**
 * Resolve one plugin's declared availability for a concrete host profile.
 * `supportTarget` lets a client with a paired gateway judge exchange and
 * network facets on that Host; it defaults to the profile itself.
 */
export function collectPluginRuntimeProfileDiagnostics(
  manifest: PluginManifest,
  runtimeProfile: PluginRuntimeProfile,
  supportTarget: RuntimeSupportTarget = runtimeProfile
): ExtensionCompatibilityDiagnostic[] {
  const declared = collectDeclaredDiagnostics(manifest, runtimeProfile)
  const derived: ExtensionCompatibilityDiagnostic[] = []
  for (const provider of manifest.authProviders ?? []) {
    const methods = provider.methods ?? ["oauth-pkce"]
    const support = methods.map((method) => ({
      method,
      ...resolveAuthMethodSupport(method, supportTarget, provider),
    }))
    const allBlocked = support.every((entry) => entry.availability === "blocked")
    for (const entry of support) {
      if (entry.availability === "supported") continue
      derived.push({
        code: `runtime.${runtimeProfile}.auth.${provider.id}.${entry.method}`,
        severity: allBlocked ? "error" : "warning",
        field: `authProviders.${provider.id}.methods`,
        message: `${provider.label}: ${entry.method}: ${entry.reason}`,
        reason: entry.reason,
        recovery: [...entry.recovery],
      })
    }
  }
  const addFacet = (facet: "sync:background" | "network:cross-origin") => {
    const entry = resolveRuntimeSupport(facet, supportTarget)
    if (entry.availability === "supported") return
    derived.push({
      code: `runtime.${runtimeProfile}.${facet}`,
      severity: "warning",
      message: `${facet}: ${entry.reason}`,
      reason: entry.reason,
      recovery: [...entry.recovery],
    })
  }
  if (manifest.permissions?.includes("sync:run")) addFacet("sync:background")
  const networkDomains = [
    ...(manifest.networkAccess?.allowedDomains ?? []),
    ...(manifest.networkAccess?.rules?.map((rule) => rule.domain) ?? []),
  ]
  if (
    networkDomains.some((domain) => !["localhost", "127.0.0.1", "[::1]"].includes(domain)) &&
    (runtimeProfile === "browser" || runtimeProfile === "mobile")
  )
    addFacet("network:cross-origin")
  // plugin-contract has zero Host aliases, so the honesty warning lives here.
  if (
    manifest.runtimeCompatibility?.[runtimeProfile]?.availability === "supported" &&
    derived.some((entry) => entry.severity === "error")
  ) {
    derived.push({
      code: `runtime.${runtimeProfile}.declaration-mismatch`,
      severity: "warning",
      field: `runtimeCompatibility.${runtimeProfile}`,
      message: `Declared support conflicts with Host-derived runtime requirements.`,
    })
  }
  return [...declared, ...derived]
}

/**
 * What the manifest says about one profile, and the profile it was read from
 * when the manifest leaves that one out. A phone runs what a browser runs. A
 * Host without a screen runs what the desktop's Node side or a browser runs,
 * whichever the plugin is built for.
 *
 * The one place that decides this. The manager asks once, before a plugin
 * loads; whatever it lets start may then run in full, and the parts that need a
 * screen are skipped (`SCREEN_ONLY_CALLS`, `needsScreen`), not judged again.
 */
export function declaredRuntimeCompatibility(
  manifest: PluginManifest,
  runtimeProfile: PluginRuntimeProfile
): { compatibility?: PluginRuntimeCompatibilityTarget; inheritedFrom?: "browser" | "tauri" } {
  const declared = manifest.runtimeCompatibility
  const own = declared?.[runtimeProfile]
  if (own) return { compatibility: own }
  if (runtimeProfile === "mobile")
    return { compatibility: declared?.browser, inheritedFrom: "browser" }
  if (runtimeProfile !== "headless") return {}
  const nativeOrNodeTarget =
    manifest.type !== "frontend" ||
    Boolean(manifest.engines?.node || declared?.tauri?.entrypoint === "node")
  const inheritedFrom = nativeOrNodeTarget ? "tauri" : "browser"
  return { compatibility: declared?.[inheritedFrom], inheritedFrom }
}

function collectDeclaredDiagnostics(
  manifest: PluginManifest,
  runtimeProfile: PluginRuntimeProfile
): ExtensionCompatibilityDiagnostic[] {
  const { compatibility, inheritedFrom } = declaredRuntimeCompatibility(manifest, runtimeProfile)

  const fallbackNote = inheritedFrom ? ` (inherited from ${inheritedFrom} compatibility)` : ""
  if (!compatibility) {
    if (runtimeProfile === "tauri") return []
    return [
      {
        code: `runtime.${runtimeProfile}.unsupported`,
        severity: "error",
        message: `Plugin ${manifest.id} does not declare ${runtimeProfile} runtime compatibility.`,
        hint: `Add ${runtimeProfile} runtime compatibility metadata before enabling this plugin in ${runtimeProfile} mode.`,
      },
    ]
  }
  if (compatibility.availability === "supported") return []
  if (compatibility.availability === "degraded") {
    return [
      {
        code: `runtime.${runtimeProfile}.degraded`,
        severity: "warning",
        message:
          compatibility.reason ||
          `Plugin ${manifest.id} is only partially supported in ${runtimeProfile} runtime${fallbackNote}.`,
        hint: compatibility.entrypoint
          ? `${runtimeProfile} bundle entrypoint: ${compatibility.entrypoint}`
          : undefined,
        reason: compatibility.reason,
        recovery: compatibility.recovery,
      },
    ]
  }
  return [
    {
      code: `runtime.${runtimeProfile}.unsupported`,
      severity: "error",
      message:
        compatibility.reason ||
        `Plugin ${manifest.id} is blocked in ${runtimeProfile} runtime${fallbackNote}.`,
      hint: compatibility.entrypoint
        ? `Declared ${runtimeProfile} entrypoint: ${compatibility.entrypoint}`
        : undefined,
      reason: compatibility.reason,
      recovery: compatibility.recovery,
    },
  ]
}
