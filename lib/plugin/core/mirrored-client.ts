/**
 * Whether this runtime's plugin tables mirror a host's rather than being the
 * authority. A leaf module so anything on the install path can ask without
 * importing the enable/disable path (and through it the plugin manager).
 */

import {
  getActiveRuntimeTargetContext,
  LOCAL_HOST_TARGET_ID,
  UNNAMED_PHONE_TARGET_ID,
} from "@/lib/runtime/runtime-target-context"
import type { PluginRow } from "@/lib/db/plugin-types"
import { isCapacitor } from "@/lib/platform/detect"
import { hasWebCompanionTarget } from "@/lib/platform/web-companion"

/**
 * True when this runtime's `plugins` rows mirror some host's rather than being
 * the authority. Exported so surfaces can label the affordance honestly, since
 * a queued toggle is not the same promise as an applied one.
 */
export function isMirroredPluginClient(): boolean {
  if (!isCapacitor()) return hasWebCompanionTarget()
  const id = getActiveRuntimeTargetContext()?.targetId
  return id !== UNNAMED_PHONE_TARGET_ID && id !== LOCAL_HOST_TARGET_ID
}

export type MirroredPluginRow = Pick<PluginRow, "id" | "enabled" | "status" | "lifecycle">
type MirrorListener = (
  rows: readonly MirroredPluginRow[],
  removed: readonly string[],
  assertCurrent: () => void
) => Promise<void>

const listeners = new Set<MirrorListener>()

export function subscribeMirroredPluginRows(listener: MirrorListener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export async function publishMirroredPluginRows(
  rows: readonly MirroredPluginRow[],
  removed: readonly string[],
  assertCurrent: () => void
): Promise<void> {
  for (const listener of listeners) {
    assertCurrent()
    await listener(rows, removed, assertCurrent)
  }
}
