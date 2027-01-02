/**
 * Plugin config writes that are not the user's edit: an activation giving a
 * member the cogset's config, a cogpack import saving secrets. The write-through
 * records what the user changes, so it asks here first.
 *
 * A write is recognized by its plugin and its non-secret values, not by the
 * time it happens at: an edit made while one is under way is still an edit.
 */

import { stripSecretConfig } from "@/lib/plugin/core/config-secrets"
import { stableJson } from "@/lib/utils/stable-json"

interface ConfigWrite {
  pluginId: string
  manifest: unknown
  config: string
}

const underWay = new Set<ConfigWrite>()

/** Secrets are left out: the store replaces them with a keychain reference. */
function plainConfig(config: Record<string, unknown>, manifest: unknown): string {
  return stableJson(stripSecretConfig(config, manifest))
}

/** Run `write`, which saves `config` for `pluginId`, without it reading as a user's edit. */
export async function writeConfigUnrecorded(
  pluginId: string,
  config: Record<string, unknown>,
  manifest: unknown,
  write: () => Promise<void>
): Promise<void> {
  const entry = { pluginId, manifest, config: plainConfig(config, manifest) }
  underWay.add(entry)
  try {
    await write()
  } finally {
    underWay.delete(entry)
  }
}

export function isUnrecordedConfigWrite(
  pluginId: string,
  config: Record<string, unknown>
): boolean {
  return [...underWay].some(
    (entry) => entry.pluginId === pluginId && entry.config === plainConfig(config, entry.manifest)
  )
}
