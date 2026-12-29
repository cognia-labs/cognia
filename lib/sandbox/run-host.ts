/**
 * The Host that this window's work runs on now, as far as it decides where that
 * work runs (`decideRunPlace`): this one, or the one the window works with.
 */

import { isPoolDisabled } from "@/lib/project-environment/environment-client"
import type { RunHost } from "@/lib/project-environment/runtime-selection"
import { isHeadlessHost } from "@/lib/platform/detect"
import type { EnvironmentCatalogView } from "@/types/sandbox/environment-catalog"

type ReadCatalog = () => Promise<Pick<EnvironmentCatalogView, "multiTenant">>

/**
 * Whether an organization shares the always-on Host that answers `catalog`.
 * Rejects when the Host did not say.
 */
export async function isSharedHost(catalog: ReadCatalog): Promise<boolean> {
  try {
    return (await catalog()).multiTenant
  } catch (error) {
    // A shared Host does not start without its sandbox pool.
    if (isPoolDisabled(error)) return false
    throw error
  }
}

/**
 * Only an always-on Host can be shared, so no other one pays for reading the
 * catalog, which is where another Host says so.
 */
export async function currentRunHost(catalog: ReadCatalog): Promise<RunHost> {
  const here = isHeadlessHost()
  if (!here) {
    const { runsOnAlwaysOnHost } = await import("@/lib/chat/session-host-binding")
    if (!runsOnAlwaysOnHost(undefined)) return { alwaysOn: false, multiTenant: false }
  }
  if (here && process.env.COGNIA_DEPLOYMENT_MODE === "multi-tenant") {
    return { alwaysOn: true, multiTenant: true }
  }
  // A Host whose catalog cannot be read refuses what it does not allow itself.
  return { alwaysOn: true, multiTenant: await isSharedHost(catalog).catch(() => false) }
}
