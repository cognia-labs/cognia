/**
 * Whether a paired Host owns the aliases this device shows.
 *
 * A paired phone or browser holds a copy of the Host's aliases
 * (`SETTINGS_SYNC.modelMappings`) and changes nothing in it: neither the user's
 * edits, nor the tiers, nor what follows from switching a provider off here.
 *
 * Read from the settings row rather than only from the runtime snapshot, which
 * is still empty while the paired database is being opened at start-up. On a
 * phone that never chose a mode the snapshot is the only one that knows.
 */

import type { AppSettings } from "@cognia/agent-config-types"

import { detectPlatform } from "@/lib/platform/detect"
import { hasWebCompanionTarget } from "@/lib/platform/web-companion"
import { getRuntimeSnapshot } from "@/lib/runtime/runtime-snapshot-store"
import { resolveRuntimeTarget } from "@/lib/runtime/runtime-target"

export function aliasesFollowHost(
  settings: Pick<AppSettings, "mobileRuntimeMode"> | null | undefined
): boolean {
  const target =
    resolveRuntimeTarget({
      platform: detectPlatform(),
      mobileRuntimeMode: settings?.mobileRuntimeMode,
      webCompanionConfigured: hasWebCompanionTarget(),
    }) ?? getRuntimeSnapshot().target
  return target?.kind === "companion"
}
