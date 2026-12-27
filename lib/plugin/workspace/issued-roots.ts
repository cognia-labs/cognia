/**
 * The checkouts that the Host made for a plugin (`ctx.workspace.acquire`), such
 * as a clone or the isolated workspace of a Bot run. They lie outside the
 * projects the user has open, so an API that takes a workspace root from the
 * plugin asks here whether the Host handed it out.
 */

import type { PluginWorkspaceHandle } from "@cognia/plugin-contract/lib/plugin/workspace/acquire"

const issued = new Map<string, Set<string>>()

export function noteIssuedRoot(
  pluginId: string,
  handle: Pick<PluginWorkspaceHandle, "root" | "origin">
): void {
  // The other origins are inside an open project already.
  if (handle.origin !== "clone" && handle.origin !== "bot-run") return
  const roots = issued.get(pluginId) ?? new Set<string>()
  roots.add(handle.root)
  issued.set(pluginId, roots)
}

export function forgetIssuedRoot(pluginId: string, root: string): void {
  issued.get(pluginId)?.delete(root)
}

export function forgetIssuedRoots(pluginId: string): void {
  issued.delete(pluginId)
}

export function issuedRoots(pluginId: string): string[] {
  return [...(issued.get(pluginId) ?? [])]
}
