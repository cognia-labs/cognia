import { defineHostModule } from "@/lib/modules/define"

// Appearance (ADR-0007, ADR-0148): themes, backgrounds and wallpapers, style
// packs, density, motion and the lock screen backdrop. Its wallpaper image
// store is its own, so the kernel's backup writer and restorer reach the bytes
// through the `wallpaper-assets-backup` port rather than importing it, and the
// plugin host builds `ctx.theme` and registers plugin themes through its
// `pluginApi` rather than importing the theme parsers.
export default defineHostModule({
  id: "appearance",
  kind: "module",
  stage: "stable",
  acceptance: { realSmoke: "pending" },
  // The chat surface's density and message display it styles, and the theme
  // palettes it resolves the app's colours from. G4 checks this equals what it
  // imports.
  dependsOn: ["chat", "theme"],
  // Uploaded wallpaper bytes in a backup.
  provides: [{ port: "wallpaper-assets-backup", load: () => import("./wallpaper-assets-backup") }],
  // A plugin's `ctx.theme`, and the bridges that register the themes and theme
  // packs its manifest declares; the plugin host imports none of this code.
  pluginApi: {
    namespaces: ["theme"],
    bridges: ["themes", "theme-pack"],
    load: () => import("./plugin-api/plugin-api"),
  },
  // What other modules use: the app palette and theme tokens (shell, canvas,
  // code themes), the lock screen's backdrop and preferences (account), the
  // density and motion appliers the chat list and theme packs drive, contrast
  // helpers, and the VS Code theme parsers the extension installer reads.
  api: [
    "components/appearance/ambient-effect-layer.tsx",
    "components/appearance/app-toaster.tsx",
    "components/appearance/composer-decoration-layer.tsx",
    "lib/appearance/ambient-effect-registry.ts",
    "lib/appearance/background-fit.ts",
    "lib/appearance/component-style-registry.ts",
    "lib/appearance/component-styles.ts",
    "lib/appearance/composer-decoration-registry.ts",
    "lib/appearance/contrast.ts",
    "lib/appearance/cursor/effects/effect-renderer.ts",
    "lib/appearance/density-applier.tsx",
    "lib/appearance/derive-variant.ts",
    "lib/appearance/effects/ambient-particle-sim.ts",
    "lib/appearance/lock-screen-preferences.ts",
    "lib/appearance/motion-applier.tsx",
    "lib/appearance/presets.ts",
    "lib/appearance/reduced-motion.ts",
    "lib/appearance/resolve-app-palette.ts",
    "lib/appearance/shell-sync.ts",
    "lib/appearance/theme-pointers.ts",
    "lib/appearance/theme-token-catalog.ts",
    "lib/appearance/use-active-theme.ts",
    "lib/appearance/use-theme-css-vars.ts",
    "lib/appearance/vscode-theme/color-utils.ts",
    "lib/appearance/vscode-theme/parse-json.ts",
    "lib/appearance/vscode-theme/parse-vsix.ts",
    "lib/appearance/vscode-theme/token-mapping.ts",
    "lib/appearance/wallpaper-storage.ts",
  ],
})
