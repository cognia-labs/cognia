/**
 * Which plugin registry this build talks to, if any.
 *
 * Cognia runs no hosted registry, so there is no default. A registry decides
 * what code gets installed; a default naming a host nobody here operates would
 * hand that decision to whoever registers the host. A build that has a
 * registry names it with `NEXT_PUBLIC_COGNIA_PLUGIN_REGISTRY_URL`. Without one,
 * Discover does not offer the registry source and no registry request is made.
 *
 * Kept apart from `marketplace.ts`, which Discover loads on demand: its header
 * needs only this answer.
 */

/** The registry base URL without a trailing slash, or null when `value` names none. */
export function parsePluginRegistryUrl(value: string | undefined): string | null {
  const raw = value?.trim()
  if (!raw) return null
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  // Request paths are appended to it, and entries read from it are installed:
  // plain HTTP, credentials, a query and a fragment have no place in it.
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    return null
  }
  return url.toString().replace(/\/+$/, "")
}

/** The registry configured for this build, or null when it has none. */
export function configuredPluginRegistryUrl(): string | null {
  return parsePluginRegistryUrl(process.env.NEXT_PUBLIC_COGNIA_PLUGIN_REGISTRY_URL)
}
