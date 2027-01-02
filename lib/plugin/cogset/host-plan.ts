/**
 * This host's side of a cogset plan: which plugins it cannot run, the services
 * it has, and its plugin rows as the planner reads them. Activation, the
 * cogpack review and the uninstall offer all plan from here, so they answer
 * alike.
 */

import type { PluginRow } from "@/lib/db/plugin-types"
import { isPluginSwitchOn } from "@/lib/plugin/core/lifecycle-state"

import type { CogsetPlanInput, InstalledPluginView } from "./plan"

export type HostPlanContext = Pick<CogsetPlanInput, "isBlocked" | "services">

export function installedPluginView(row: PluginRow): InstalledPluginView {
  const actual = row.lifecycle?.actual
  return {
    id: row.id,
    version: row.version,
    enabled: isPluginSwitchOn(row),
    ...(actual === "waiting" ? { waiting: true } : {}),
    ...(actual === "error" || actual === "dirty" ? { failed: true } : {}),
    manifest: row.manifest,
    config: row.config,
  }
}

export async function hostPlanContext(): Promise<HostPlanContext> {
  const [
    { collectPluginRuntimeProfileDiagnostics },
    { currentRuntimeProfile },
    { pluginServiceRegistry },
  ] = await Promise.all([
    import("@/lib/plugin/core/runtime-compatibility"),
    import("@/lib/plugin/character-pack/platform-availability"),
    import("@/lib/plugin/core/service-registry"),
  ])
  const profile = currentRuntimeProfile()
  return {
    isBlocked: (plugin) =>
      collectPluginRuntimeProfileDiagnostics(plugin.manifest as never, profile).some(
        (diagnostic) => diagnostic.severity === "error"
      ),
    services: pluginServiceRegistry,
  }
}
