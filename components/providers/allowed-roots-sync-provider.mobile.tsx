/**
 * Capacitor compilation boundary. Allowed-root synchronization targets the local Tauri host only.
 * Keep the default variant for Web/Tauri without importing its native graph here.
 */
export function AllowedRootsSyncProvider({ children }: { children: React.ReactNode }) {
  return <>{children}</>
}
