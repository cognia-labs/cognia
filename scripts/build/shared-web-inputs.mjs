// Renderer imports and the plugin contract live outside the app workspaces.
export const SHARED_WEB_INPUTS = new Set([
  "crates/cognia-bootstrap-agent/standalone/presets.json",
  "crates/cognia-files/fixtures/sensitive-paths.json",
  "integrations/cognia-plugins.json",
  "src-tauri/icons/128x128.png",
  "src-tauri/wit/cognia-plugin.wit",
  "sidecar/src/providers/siwc-fetch.ts",
  "sidecar/src/providers/siwc-language-model.ts",
])
