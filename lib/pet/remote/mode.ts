// Whether this shell shows the DESKTOP's pet rather than its own (ADR-0219,
// ADR-0273 §12): every browser and phone, and a desktop window that is
// currently driving a remote host. Such a shell draws the remote pet page from
// the live `pet_get` snapshot and changes nothing locally.

import { detectPlatform, type Platform } from "@/lib/platform/detect"
import { isRemoteHostActive } from "@/lib/tauri/transport-routing"

export function isPetRemoteShell(
  deps: { platform?: Platform; remoteHostActive?: () => boolean } = {}
): boolean {
  const platform = deps.platform ?? detectPlatform()
  if (platform !== "tauri") return true
  return (deps.remoteHostActive ?? isRemoteHostActive)()
}
