import { createRecoveryProbes, type RecoveryProbeDeps, type RecoveryProbeSet } from "./probes"

/**
 * Wires the recovery probes to the real app.
 *
 * Every dependency is loaded through a dynamic `import()` for one reason: this
 * module runs when the app is *suspected of being broken*, and a static import
 * would pull the plugin, connector and sidecar graphs into the boot bundle —
 * making the diagnostics shell depend on the very subsystems it exists to
 * diagnose. Loading each one only when its probe runs also means a module that
 * throws on import is caught as that group's failure, which is exactly the
 * signal we want.
 *
 * Read-only is enforced by choosing read-only entry points, not by convention:
 * counts, list queries, a status read, and pure in-memory registries.
 */
export function createDefaultRecoveryProbeDeps(): RecoveryProbeDeps {
  return {
    countPluginRows: async () => {
      const { getDb } = await import("@/lib/db/schema")
      return getDb().plugins.count()
    },

    listPluginManifests: async () => {
      const { getDb } = await import("@/lib/db/schema")
      const rows = await getDb().plugins.toArray()
      // The validator includes the generated IDE schema. Use this snapshot,
      // since the database checkpoint's earlier count can already be stale.
      if (rows.length && !manifestValidator) await preloadManifestValidator()
      return rows.map((row) => ({ id: row.id, manifest: row.manifest, path: row.path }))
    },

    loadShippedBuiltinManifests: async () => {
      // Loaded only when a built-in row exists. A registry that throws on
      // import is a real plugins failure: discovery would throw on it too.
      const { getBrowserBuiltinRegistry } =
        await import("@/lib/plugin/core/browser-builtin-registry")
      return new Map(
        getBrowserBuiltinRegistry().map((entry) => [entry.manifest.id, entry.manifest])
      )
    },

    validateManifest: (manifest) => manifestValidator?.(manifest) ?? { valid: true },

    getPluginStartupHolds: async () => {
      const { getStartupStatus } = await import("@/lib/tauri/recovery")
      const status = await getStartupStatus()
      if (!status) return { skipUserPlugins: false, heldPluginIds: new Set<string>() }
      return {
        skipUserPlugins: status.decision.skipUserPlugins,
        heldPluginIds: new Set(status.decision.plugins.map((entry) => entry.pluginId)),
      }
    },

    getSidecarStatus: async () => {
      const { getSidecarStatus } = await import("@/lib/native/local-runtime")
      return getSidecarStatus()
    },

    listConnectorAdapterIds: () => connectorAdapterIds,

    listReferencedConnectorAdapterIds: async () => {
      // Configured adapter *instances* carry a `type` (the platform kind),
      // which is what `CONNECTOR_METADATA` is keyed by. An instance whose
      // platform this build no longer ships is precisely the case that makes
      // the connector runtime throw on boot.
      const { listAdapterInstances } = await import("@/lib/db/adapter-instances")
      const rows = await listAdapterInstances()
      return [...new Set(rows.map((row) => row.type))]
    },

    listWorkflowIds: async () => {
      const { listWorkflows } = await import("@/lib/db/workflows")
      const rows = await listWorkflows()
      return rows.map((row) => row.id)
    },

    listExternalAgentIds: async () => {
      const { listExternalAgents } = await import("@/lib/native/external-agent")
      return listExternalAgents()
    },
  }
}

// The probe predicates stay synchronous once their inputs have been read.
let manifestValidator: ((manifest: unknown) => { valid: boolean }) | undefined
let connectorAdapterIds: readonly string[] = []

async function preloadManifestValidator(): Promise<void> {
  try {
    const { validatePluginManifest } = await import("@/lib/plugin/core/validation")
    manifestValidator = (manifest) => validatePluginManifest(manifest)
  } catch {
    // Missing probe data alone must not condemn a plugin. Retry on the next read.
    manifestValidator = undefined
  }
}

/** Explicit preload still prepares both lookups. Boot can wait for the plugin rows. */
export async function preloadRecoveryProbeRegistries({
  deferManifest = false,
}: { deferManifest?: boolean } = {}): Promise<void> {
  if (!deferManifest) await preloadManifestValidator()
  try {
    const { listConnectorMetadata } = await import("@/lib/connectors/adapter-metadata")
    connectorAdapterIds = listConnectorMetadata().map((meta) => meta.type)
  } catch {
    connectorAdapterIds = []
  }
}

/** Test seam — resets the module-level registries between cases. */
export function resetRecoveryProbeRegistries(): void {
  manifestValidator = undefined
  connectorAdapterIds = []
}

/** The probe set the boot gate runs. */
export async function createDefaultRecoveryProbes(): Promise<RecoveryProbeSet> {
  await preloadRecoveryProbeRegistries({ deferManifest: true })
  return createRecoveryProbes(createDefaultRecoveryProbeDeps())
}
