import type { VendorRoots } from "@/lib/agent-roots"
import { probeRootKeysForMigrationVendor } from "@/lib/agent-ecosystem/catalog"
import { MIGRATION_VENDORS, type MigrationVendor, type MigrationVendorProbe } from "./types"

export interface ProbeVendorsDeps {
  roots: () => Promise<VendorRoots>
  exists: (path: string) => Promise<boolean>
  readAgentConfig: (vendor: MigrationVendor) => Promise<{ exists: boolean; path: string | null }>
}

async function defaultDeps(): Promise<ProbeVendorsDeps> {
  const [{ resolveVendorRoots }, { exists }, { readAgentConfig }, { realSessionFs }] =
    await Promise.all([
      import("@/lib/agent-roots"),
      import("@/lib/file/file-operations"),
      import("@/lib/native/agent-config"),
      import("@/lib/session-import/fs"),
    ])
  const sessionFs = realSessionFs()
  return {
    roots: resolveVendorRoots,
    exists: async (path) => {
      if (await exists(path).catch(() => false)) return true
      return sessionFs.exists(path).catch(() => false)
    },
    readAgentConfig: (vendor) => readAgentConfig(vendor),
  }
}

export async function probeVendors(deps?: ProbeVendorsDeps): Promise<MigrationVendorProbe[]> {
  const resolved = deps ?? (await defaultDeps())
  const roots = await resolved.roots()
  // The catalog's `probeRootKeys` are ordered and checked sequentially: the
  // first existing directory wins (preserving OpenCode's data-dir preference
  // without probing the fallback when the primary exists), while falling
  // through to confined history roots on Tauri when general plugin-fs cannot
  // stat an external config directory.
  const rootsFor = (vendor: MigrationVendor): string[] => {
    const keys = probeRootKeysForMigrationVendor(vendor)
    const values = roots as unknown as Record<string, string | undefined>
    const candidates: string[] = []
    for (const key of keys) {
      const value = values[key]
      if (value && !candidates.includes(value)) candidates.push(value)
    }
    return candidates
  }
  return Promise.all(
    MIGRATION_VENDORS.map(async (vendor) => {
      let config: { exists: boolean; path: string | null } = { exists: false, path: null }
      try {
        config = await resolved.readAgentConfig(vendor)
      } catch {
        // Directory probe still identifies installs whose config is absent.
      }
      let rootExists = false
      for (const root of rootsFor(vendor)) {
        if (await resolved.exists(root).catch(() => false)) {
          rootExists = true
          break
        }
      }
      return {
        vendor,
        installed: config.exists || rootExists,
        ...(config.path ? { configPath: config.path } : {}),
      }
    })
  )
}
