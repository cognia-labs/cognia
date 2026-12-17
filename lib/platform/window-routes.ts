/**
 * Top-level routes in app/(window), shared by the inline recovery script,
 * the application frame fallback and shell chrome. The region picker is a
 * child of /selection-toolbar. Keep this list free of runtime dependencies.
 */
export const WINDOW_ROUTE_PREFIXES = [
  "/chat-copilot",
  "/island",
  "/pet-overlay",
  "/pet-popup",
  "/recorder-controller",
  "/selection-toolbar",
  "/tray-panel",
  "/usage-dock",
] as const
