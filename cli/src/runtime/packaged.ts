/**
 * Whether this process is a standalone executable. A leaf module with no
 * imports, so the lightweight entry modes (the built-in hook runner) can ask
 * without loading the bootstrap's graph.
 */

export interface PackagedRuntimeProbe {
  pkg?: unknown
  bunStandalone?: boolean
}

/** True when running inside either supported standalone executable runtime. */
export function isPackaged(probe?: PackagedRuntimeProbe): boolean {
  const runtime = probe ?? {
    pkg: (process as { pkg?: unknown }).pkg,
    bunStandalone: Boolean(
      (globalThis as { Bun?: { isStandaloneExecutable?: boolean } }).Bun?.isStandaloneExecutable
    ),
  }
  return Boolean(runtime.pkg) || runtime.bunStandalone === true
}
