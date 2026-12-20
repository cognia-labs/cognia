// Built-in theme packs shipped with Cognia. Consumed alongside plugin-registered
// theme packs in `ThemePackTab` through the exact same `applyThemePack` pipeline
// (zero duplication between built-in and plugin seasonal looks).

import type { RegisteredThemePack } from "@/lib/theme/theme-pack-registry"
import {
  BUILTIN_GLACIER_AMBIENT_ID,
  BUILTIN_GLACIER_DECORATION_ID,
} from "@cognia/plugin-contract/types/appearance/index"

function encodePreviewSvg(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg.replace(/\s+/g, " ").trim())}`
}

const GLACIER_PREVIEW_DARK = encodePreviewSvg(`
  <svg xmlns="http://www.w3.org/2000/svg" width="320" height="140" viewBox="0 0 320 140">
    <defs>
      <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="#091322" />
        <stop offset="60%" stop-color="#070a0f" />
        <stop offset="100%" stop-color="#0d1b2d" />
      </linearGradient>
      <radialGradient id="a1" cx="25%" cy="10%" r="60%">
        <stop offset="0%" stop-color="#38bdf8" stop-opacity="0.34" />
        <stop offset="100%" stop-color="#38bdf8" stop-opacity="0" />
      </radialGradient>
    </defs>
    <rect width="320" height="140" fill="url(#bg)" />
    <rect width="320" height="140" fill="url(#a1)" />
    <rect x="44" y="78" width="232" height="44" rx="12" fill="rgba(16,22,31,0.82)" stroke="rgba(186,224,255,0.28)" />
    <path d="M52,79 C76,72 108,77 148,73 C190,69 224,76 268,79 Z" fill="#dff2ff" opacity="0.92" />
    <circle cx="88" cy="44" r="2" fill="#e0f2fe" opacity="0.8" />
    <circle cx="152" cy="30" r="1.5" fill="#bae6fd" opacity="0.7" />
    <circle cx="218" cy="50" r="2.2" fill="#e0f2fe" opacity="0.85" />
    <circle cx="256" cy="28" r="1.4" fill="#7dd3fc" opacity="0.75" />
  </svg>
`)

const GLACIER_PREVIEW_LIGHT = encodePreviewSvg(`
  <svg xmlns="http://www.w3.org/2000/svg" width="320" height="140" viewBox="0 0 320 140">
    <defs>
      <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="#e8f3fc" />
        <stop offset="100%" stop-color="#f7fbff" />
      </linearGradient>
      <radialGradient id="a1" cx="25%" cy="10%" r="60%">
        <stop offset="0%" stop-color="#38bdf8" stop-opacity="0.24" />
        <stop offset="100%" stop-color="#38bdf8" stop-opacity="0" />
      </radialGradient>
    </defs>
    <rect width="320" height="140" fill="url(#bg)" />
    <rect width="320" height="140" fill="url(#a1)" />
    <rect x="44" y="78" width="232" height="44" rx="12" fill="rgba(255,255,255,0.88)" stroke="rgba(14,116,178,0.22)" />
    <path d="M52,79 C76,72 108,77 148,73 C190,69 224,76 268,79 Z" fill="#ffffff" stroke="#bae6fd" stroke-width="0.9" />
    <circle cx="88" cy="44" r="2" fill="#38bdf8" opacity="0.55" />
    <circle cx="152" cy="30" r="1.5" fill="#0284c7" opacity="0.45" />
    <circle cx="218" cy="50" r="2.2" fill="#38bdf8" opacity="0.6" />
  </svg>
`)

export const BUILTIN_GLACIER_WINTER_PACK: RegisteredThemePack = {
  id: "glacier-winter",
  name: "Glacier Winter",
  description:
    "Paired Glacier Onyx dark & Alabaster Frost light palette, frosted glass surfaces, crystalline composer frost, top-rim snowdrift, and gentle snowfall.",
  pluginId: "builtin",
  pluginName: "Cognia",
  preview: {
    dark: GLACIER_PREVIEW_DARK,
    light: GLACIER_PREVIEW_LIGHT,
  },
  applies: {
    themeId: "Glacier Winter",
    wallpapers: {
      dark: "preset-gradient-glacier-dark",
      light: "preset-gradient-glacier-light",
    },
    wallpaperDefaults: {
      opacity: 0.9,
      blurPx: 0,
      scope: "all",
    },
    surfaceTonality: "frosted",
    composerDecorationId: BUILTIN_GLACIER_DECORATION_ID,
    ambientEffectId: BUILTIN_GLACIER_AMBIENT_ID,
    codeTheme: "catppuccin",
    radius: 0.75,
  },
}

export const BUILTIN_THEME_PACKS: readonly RegisteredThemePack[] = [BUILTIN_GLACIER_WINTER_PACK]
