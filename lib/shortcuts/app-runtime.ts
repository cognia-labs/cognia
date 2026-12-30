// In-memory registry of live `app`-scope shortcut handlers. A feature mounts a
// handler via `useAppShortcut`; the single `use-app-shortcut-dispatcher` reads
// this registry on every keydown. Mount-scoping is the guard: a handler only
// exists while its panel is mounted, so "only when X is focused/open" falls out
// for free. This module is framework-agnostic (no React) so it unit-tests in
// node.

import type { Chord } from "./types"

export interface AppShortcutRegistration {
  /** Shortcut id — also the catalog key and, unless `commandId` overrides, the plugin dispatch id. */
  id: string
  /** Fired when a matching chord is pressed and all guards pass. */
  handler: (event: KeyboardEvent) => void
  /** When-clause gating activation; evaluated by the dispatcher. */
  when?: string
  /** Allow firing even while an editable control is focused. Defaults to false. */
  allowInEditable?: boolean
  /** Call `event.preventDefault()` before the handler runs. */
  preventDefault?: boolean
  /** Editor surfaces whose descendants also count as editable (Monaco, CodeMirror). */
  editorSelectors?: string[]
  /** Plugin/command dispatch id; defaults to `id`. */
  commandId?: string
}

/** Resolves the set of chords currently accepted for a shortcut id (store-aware). */
export type AcceptedChordResolver = (id: string) => Chord[]

/** Every mounted handler per id, oldest first. The last one is the live one. */
const registrations = new Map<string, AppShortcutRegistration[]>()

/**
 * Register a handler. The latest registration for an id is the live one (last
 * mount wins); the ones under it stay registered, so when it unmounts the
 * shortcut goes back to whoever had it. The returned disposer removes *this*
 * registration wherever it stands, so an unmount cannot clobber a remount.
 */
export function registerAppShortcut(registration: AppShortcutRegistration): () => void {
  const { id } = registration
  registrations.set(id, [...(registrations.get(id) ?? []), registration])
  return () => {
    const rest = (registrations.get(id) ?? []).filter((entry) => entry !== registration)
    if (rest.length > 0) registrations.set(id, rest)
    else registrations.delete(id)
  }
}

/** The live registration for `id`, if any. */
export function getAppRegistration(id: string): AppShortcutRegistration | undefined {
  return registrations.get(id)?.at(-1)
}

/** The live registration of every id, in the order the ids were first registered. */
export function listAppRegistrations(): AppShortcutRegistration[] {
  return [...registrations.values()].flatMap((entries) => entries.at(-1) ?? [])
}

/**
 * Registrations whose current accepted chords include `normalizedChord`, in
 * registration order. The dispatcher then applies editable / when guards and
 * fires the first survivor (first-match-wins ⇒ no double-fire).
 */
export function matchingAppShortcuts(
  normalizedChord: Chord,
  resolveAcceptedChords: AcceptedChordResolver
): AppShortcutRegistration[] {
  const hits: AppShortcutRegistration[] = []
  for (const registration of listAppRegistrations()) {
    if (resolveAcceptedChords(registration.id).includes(normalizedChord)) {
      hits.push(registration)
    }
  }
  return hits
}

/** Test-only: drop every registration. */
export function __resetAppRuntimeForTesting(): void {
  registrations.clear()
}
