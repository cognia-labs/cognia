/**
 * Pure runtime device-platform helper shared by device-identity provenance
 * (`lib/device/device-identity.ts`) and pairing UI helpers
 * (`components/connectivity/pair/pair-helpers.ts`) without pulling UI
 * components into headless/lib code.
 */

export function getDevicePlatform(): string {
  if (typeof window === "undefined") return "unknown"
  const cap = (window as { Capacitor?: { getPlatform?: () => string } }).Capacitor
  if (cap?.getPlatform) {
    return cap.getPlatform()
  }
  return "web"
}
