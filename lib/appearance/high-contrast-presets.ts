// High-contrast theme presets targeting WCAG AAA (≥ 7:1) for normal text on
// every critical surface pair — covering all 58 catalog tokens (base + status,
// prose, charts, workflow categories/states, brand, and effort accent) so
// nothing silently falls back to standard-contrast defaults while High
// Contrast is enabled.
//
// Designed as a static override, not a generated palette: regenerated
// presets would risk drift below the AAA threshold. The token shape mirrors
// `ResolvedThemeColors` / `ThemeColors` exactly so the result can be merged
// into the normal apply path with no special-casing in `CustomThemeApplier`.

import type { ResolvedThemeColors, ThemeColors } from "@cognia/plugin-contract/types/plugin/plugin"
import type { HighContrastMode } from "@cognia/plugin-contract/types/appearance/index"

export const HIGH_CONTRAST_LIGHT: ResolvedThemeColors = {
  background: "oklch(1 0 0)",
  foreground: "oklch(0.05 0 0)",
  card: "oklch(1 0 0)",
  cardForeground: "oklch(0.05 0 0)",
  popover: "oklch(1 0 0)",
  popoverForeground: "oklch(0.05 0 0)",
  primary: "oklch(0.18 0.13 264)",
  primaryForeground: "oklch(1 0 0)",
  secondary: "oklch(0.95 0 0)",
  secondaryForeground: "oklch(0.05 0 0)",
  accent: "oklch(0.18 0.13 264)",
  accentForeground: "oklch(1 0 0)",
  muted: "oklch(0.95 0 0)",
  mutedForeground: "oklch(0.25 0 0)",
  destructive: "oklch(0.4 0.22 27)",
  destructiveForeground: "oklch(1 0 0)",
  border: "oklch(0.55 0 0)",
  input: "oklch(0.45 0 0)",
  ring: "oklch(0.25 0.13 264)",
  sidebar: "oklch(0.97 0 0)",
  sidebarForeground: "oklch(0.05 0 0)",
  sidebarPrimary: "oklch(0.18 0.13 264)",
  sidebarPrimaryForeground: "oklch(1 0 0)",
  sidebarAccent: "oklch(0.9 0 0)",
  sidebarAccentForeground: "oklch(0.05 0 0)",
  sidebarBorder: "oklch(0.55 0 0)",
  sidebarRing: "oklch(0.25 0.13 264)",
  // Advanced tokens — tuned for WCAG AAA (≥ 7:1) against pure white and with
  // pure-white foregrounds on status fills.
  brandAction: "oklch(0.37 0.11 215)",
  brandApproval: "oklch(0.42 0.12 72)",
  brandWash: "oklch(0.95 0.015 215)",
  link: "oklch(0.34 0.17 262)",
  mark: "oklch(0.88 0.18 95)",
  success: "oklch(0.39 0.13 145)",
  successForeground: "oklch(1 0 0)",
  warning: "oklch(0.42 0.12 75)",
  warningForeground: "oklch(1 0 0)",
  info: "oklch(0.36 0.13 235)",
  infoForeground: "oklch(1 0 0)",
  chart1: "oklch(0.34 0.17 262)",
  chart2: "oklch(0.39 0.13 145)",
  chart3: "oklch(0.42 0.13 55)",
  chart4: "oklch(0.36 0.18 305)",
  chart5: "oklch(0.4 0.2 25)",
  workflowTrigger: "oklch(0.39 0.13 145)",
  workflowAction: "oklch(0.36 0.13 235)",
  workflowAi: "oklch(0.36 0.18 300)",
  workflowFlow: "oklch(0.42 0.12 72)",
  workflowData: "oklch(0.4 0.2 20)",
  workflowIo: "oklch(0.37 0.11 200)",
  workflowAnnotation: "oklch(0.3 0.01 270)",
  workflowStatusIdle: "oklch(0.3 0.01 270)",
  workflowStatusRunning: "oklch(0.42 0.12 75)",
  workflowStatusSucceeded: "oklch(0.39 0.13 145)",
  workflowStatusFailed: "oklch(0.4 0.22 27)",
  workflowStatusSkipped: "oklch(0.35 0.01 270)",
  workflowStatusWaiting: "oklch(0.36 0.13 235)",
  effortUltra: "oklch(0.35 0.19 296)",
  effortUltraMuted: "oklch(0.35 0.19 296 / 22%)",
}

export const HIGH_CONTRAST_DARK: ResolvedThemeColors = {
  background: "oklch(0 0 0)",
  foreground: "oklch(1 0 0)",
  card: "oklch(0.1 0 0)",
  cardForeground: "oklch(1 0 0)",
  popover: "oklch(0.1 0 0)",
  popoverForeground: "oklch(1 0 0)",
  primary: "oklch(0.85 0.18 264)",
  primaryForeground: "oklch(0.05 0 0)",
  secondary: "oklch(0.18 0 0)",
  secondaryForeground: "oklch(1 0 0)",
  accent: "oklch(0.85 0.18 264)",
  accentForeground: "oklch(0.05 0 0)",
  muted: "oklch(0.15 0 0)",
  mutedForeground: "oklch(0.85 0 0)",
  destructive: "oklch(0.7 0.22 27)",
  destructiveForeground: "oklch(0.05 0 0)",
  border: "oklch(0.5 0 0)",
  input: "oklch(0.55 0 0)",
  ring: "oklch(0.85 0.18 264)",
  sidebar: "oklch(0.08 0 0)",
  sidebarForeground: "oklch(1 0 0)",
  sidebarPrimary: "oklch(0.85 0.18 264)",
  sidebarPrimaryForeground: "oklch(0.05 0 0)",
  sidebarAccent: "oklch(0.2 0 0)",
  sidebarAccentForeground: "oklch(1 0 0)",
  sidebarBorder: "oklch(0.5 0 0)",
  sidebarRing: "oklch(0.85 0.18 264)",
  // Advanced tokens — luminous AAA (≥ 7:1) tones against pure black and with
  // near-black foregrounds on status fills.
  brandAction: "oklch(0.86 0.12 205)",
  brandApproval: "oklch(0.86 0.15 80)",
  brandWash: "oklch(0.14 0.03 205)",
  link: "oklch(0.85 0.14 252)",
  mark: "oklch(0.78 0.16 92)",
  success: "oklch(0.82 0.17 148)",
  successForeground: "oklch(0.05 0 0)",
  warning: "oklch(0.88 0.17 85)",
  warningForeground: "oklch(0.05 0 0)",
  info: "oklch(0.83 0.14 225)",
  infoForeground: "oklch(0.05 0 0)",
  chart1: "oklch(0.82 0.15 255)",
  chart2: "oklch(0.82 0.17 152)",
  chart3: "oklch(0.86 0.16 75)",
  chart4: "oklch(0.8 0.19 305)",
  chart5: "oklch(0.78 0.2 22)",
  workflowTrigger: "oklch(0.82 0.17 148)",
  workflowAction: "oklch(0.83 0.14 225)",
  workflowAi: "oklch(0.8 0.19 300)",
  workflowFlow: "oklch(0.86 0.16 75)",
  workflowData: "oklch(0.78 0.2 20)",
  workflowIo: "oklch(0.85 0.13 195)",
  workflowAnnotation: "oklch(0.82 0.01 270)",
  workflowStatusIdle: "oklch(0.82 0.01 270)",
  workflowStatusRunning: "oklch(0.88 0.17 85)",
  workflowStatusSucceeded: "oklch(0.82 0.17 148)",
  workflowStatusFailed: "oklch(0.7 0.22 27)",
  workflowStatusSkipped: "oklch(0.76 0.01 270)",
  workflowStatusWaiting: "oklch(0.83 0.14 225)",
  effortUltra: "oklch(0.8 0.19 296)",
  effortUltraMuted: "oklch(0.8 0.19 296 / 28%)",
}

/**
 * Returns the high-contrast token override for the given mode, or null when
 * disabled. The returned object is a fresh copy each call so the caller may
 * mutate.
 */
export function highContrastOverride(mode: HighContrastMode): ThemeColors | null {
  if (mode === "off") return null
  return mode === "light" ? { ...HIGH_CONTRAST_LIGHT } : { ...HIGH_CONTRAST_DARK }
}
