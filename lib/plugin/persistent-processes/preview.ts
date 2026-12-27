/**
 * The page of a persistent process. The address comes from the instance and the
 * declaration, never from the plugin's code, and always names the loopback host
 * that the app's content security policy admits.
 */

import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"

import type { PersistentProcessRecord } from "./client"

export function previewUrlOf(
  manifest: Pick<PluginManifest, "persistentProcesses">,
  record: Pick<PersistentProcessRecord, "declarationId" | "ports" | "state">
): string | undefined {
  if (record.state !== "ready" && record.state !== "unhealthy") return undefined
  const preview = manifest.persistentProcesses?.find(
    (entry) => entry.id === record.declarationId
  )?.preview
  const port = preview && record.ports[preview.port]
  if (!port) return undefined
  const path = preview.path ?? "/"
  return `http://127.0.0.1:${port}${path.startsWith("/") ? path : `/${path}`}`
}
