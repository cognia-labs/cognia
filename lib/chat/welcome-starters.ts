/**
 * How the welcome orders its starter suggestions (ADR-0270 §6, amendment A4).
 *
 * The built-in coding and general sets are the welcome's own, ordered 10 to
 * 40, and modules add starters through their UI manifests' `welcomeStarters`.
 * Each fits a context: `workspace` where the conversation has a working
 * directory with a shell, `general` where it has none, `any` in both. The row
 * shows the first {@link WELCOME_STARTERS_SHOWN} for the context and puts the
 * rest behind More suggestions. A starter that names a setting is left out
 * while that setting reads `false`.
 */

import type { WelcomeStarterContext } from "@/lib/modules/manifest-types"

/** How many starters the welcome's row shows before More suggestions. */
export const WELCOME_STARTERS_SHOWN = 4

export interface WelcomeStarterCandidate<T> {
  context: WelcomeStarterContext
  /** Position among the context's starters; the built-in sets hold 10, 20, 30 and 40. */
  order: number
  /** A built-in starter goes first on a tie. */
  builtIn: boolean
  /** The on-by-default setting the prompt depends on (`"artifacts.agentAuthoring"`). */
  setting?: string
  value: T
}

/** Whether a starter of `context` fits a conversation with or without a working directory. */
export function welcomeStarterFits(
  context: WelcomeStarterContext,
  workspaceAvailable: boolean
): boolean {
  return context === "any" || (context === "workspace") === workspaceAvailable
}

/** Whether the setting at a dotted path of `settings` reads `false`; absent reads as on. */
export function settingReadsOff(settings: unknown, path: string): boolean {
  let node: unknown = settings
  for (const part of path.split(".")) {
    if (!node || typeof node !== "object") return false
    node = (node as Record<string, unknown>)[part]
  }
  return node === false
}

/**
 * The starters that fit, in row order: by `order`, a built-in one first on a
 * tie, then as listed (callers list modules in id order, each in manifest
 * order), so the row is the same on every render and every device. A starter
 * whose setting is in `settingsOff` is left out.
 */
export function orderWelcomeStarters<T>(
  candidates: readonly WelcomeStarterCandidate<T>[],
  workspaceAvailable: boolean,
  settingsOff: readonly string[] = []
): T[] {
  return candidates
    .map((candidate, index) => ({ candidate, index }))
    .filter(
      ({ candidate }) =>
        welcomeStarterFits(candidate.context, workspaceAvailable) &&
        !(candidate.setting !== undefined && settingsOff.includes(candidate.setting))
    )
    .sort(
      (a, b) =>
        a.candidate.order - b.candidate.order ||
        Number(b.candidate.builtIn) - Number(a.candidate.builtIn) ||
        a.index - b.index
    )
    .map(({ candidate }) => candidate.value)
}

/** The row's starters and the ones behind More suggestions. */
export function splitWelcomeStarters<T>(starters: readonly T[]): { shown: T[]; more: T[] } {
  return {
    shown: starters.slice(0, WELCOME_STARTERS_SHOWN),
    more: starters.slice(WELCOME_STARTERS_SHOWN),
  }
}
