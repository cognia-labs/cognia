/**
 * Whether a paired Host owns the aliases this device shows.
 *
 * A paired phone or browser holds a copy of the Host's aliases
 * (`SETTINGS_SYNC.modelMappings`) and changes nothing in it: neither the user's
 * edits, nor the tiers, nor what follows from switching a provider off here.
 *
 * Asked at start-up already, when the paired database is open and its settings
 * are loaded but the runtime snapshot is still empty. The settings row answers
 * for a device that chose a mode. For a phone that never did, the unlock has
 * named the Host whose database it opened.
 */

import type { AppSettings } from "@cognia/agent-config-types"

import { detectPlatform } from "@/lib/platform/detect"
import { hasWebCompanionTarget } from "@/lib/platform/web-companion"
import { getRuntimeSnapshot } from "@/lib/runtime/runtime-snapshot-store"
import { resolveRuntimeTarget } from "@/lib/runtime/runtime-target"
import {
  getActiveRuntimeTargetContext,
  UNNAMED_PHONE_TARGET_ID,
} from "@/lib/runtime/runtime-target-context"

export function aliasesFollowHost(
  settings: Pick<AppSettings, "mobileRuntimeMode"> | null | undefined
): boolean {
  const platform = detectPlatform()
  const target =
    resolveRuntimeTarget({
      platform,
      mobileRuntimeMode: settings?.mobileRuntimeMode,
      webCompanionConfigured: hasWebCompanionTarget(),
    }) ?? getRuntimeSnapshot().target
  if (target || platform !== "mobile") return target?.kind === "companion"
  const open = getActiveRuntimeTargetContext()?.targetId
  return open !== undefined && open !== UNNAMED_PHONE_TARGET_ID
}
