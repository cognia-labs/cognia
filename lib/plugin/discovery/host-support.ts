/** Whether another Host can show this device what its tools know (ADR-0279). */

import {
  deviceLacksCapability,
  manifestIsPersonPartition,
  supportsHostFeatureOperation,
  type HostFeatureManifest,
} from "@/lib/platform/host-feature-manifest"

import { DISCOVERY_READ_COMMAND } from "./protocol"

/**
 * An older Host does not know the commands. What a tool knows is its user's
 * own, so a member's partition and a device that may not start programs on the
 * Host are left out too. The Host refuses them itself; this only keeps the
 * page from asking.
 */
export function hostOffersDiscovery(manifest: HostFeatureManifest | null | undefined): boolean {
  if (!supportsHostFeatureOperation(manifest, "discovery.sources", DISCOVERY_READ_COMMAND)) {
    return false
  }
  const grants = manifest?.schemaVersion === 2 ? manifest.deviceGrants : undefined
  return !manifestIsPersonPartition(manifest) && !deviceLacksCapability(grants, "process.spawn")
}
