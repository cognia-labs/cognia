/**
 * Shared lazily-loaded Tauri `invoke` accessor for plugin package installers
 * (`git-installer`, `http-installer`, `local-installer`).
 */

export type TauriPackageInvoke = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>

let cachedInvoke: TauriPackageInvoke | undefined

export async function getInstallerInvoke(): Promise<TauriPackageInvoke> {
  if (cachedInvoke) return cachedInvoke
  const mod = await import("@tauri-apps/api/core")
  cachedInvoke = mod.invoke as TauriPackageInvoke
  return cachedInvoke
}
