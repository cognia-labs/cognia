"use client"

/**
 * The raw `shortcut_list` call, with no store attached.
 *
 * `useShortcutStore` is the normal way to read bindings, but it is a zustand
 * store that also hydrates prefs — too much for the selection-toolbar overlay,
 * which mounts a minimal shell (`components/runtime/lightweight-route-shell.tsx`) and never
 * hydrates the app-wide stores. Both callers went through this one command with
 * their own inline copy of its shape; this is that shape, declared once.
 */

import { invoke } from "@tauri-apps/api/core"

import { isTauri, localTransport } from "@/lib/tauri"
import type { Chord } from "./types"

/** One row of `shortcut_list` — mirrors `ShortcutRegistry::list` in `registry.rs`. */
export interface GlobalShortcutBinding {
  id: string
  chord: Chord
}

/**
 * Named because the selection-toolbar overlay grants this command explicitly in
 * its own capability — see `OVERLAY_COMMANDS` in `lib/tauri/selection-toolbar.ts`.
 */
export const SHORTCUT_LIST_COMMAND = "shortcut_list"

/** Every currently bound global shortcut. Empty off the desktop app. */
export async function listGlobalShortcuts(): Promise<GlobalShortcutBinding[]> {
  if (!isTauri()) return []
  return (await invoke<GlobalShortcutBinding[]>(SHORTCUT_LIST_COMMAND)) ?? []
}

/** The same list keyed by id, which is how both callers actually consume it. */
export async function getGlobalShortcutChords(): Promise<Record<string, Chord>> {
  const bindings = await listGlobalShortcuts()
  return Object.fromEntries(bindings.map((binding) => [binding.id, binding.chord]))
}

// Dictation belongs to the machine where the user pressed the key, even
// when the client has an active remote execution host.
export const DICTATION_SHORTCUT_ID = "speech.dictation"

/** The only destination hint that may reach the formatter. */
export type DictationTargetKind = "chat" | "document" | "code" | "email"

/** Local to the shortcut owner. Never pass this object into a model request. */
export interface DictationTarget {
  token: string
  app: string
  bundleId: string
  expiresAtMs: number
}

export function onDictationShortcut(toggle: () => void): () => void {
  return localTransport.subscribe("dictation://toggle", toggle)
}

export async function takeDictationShortcut(capture: boolean) {
  const activation = await localTransport.call<{ target: DictationTarget | null } | null>(
    "dictation_take_shortcut",
    { capture }
  )
  if (!activation) return null
  if (activation.target === null) return { target: null }
  if (!activation.target || !capture) return null
  const { token, app, bundleId, expiresAtMs } = activation.target
  if (
    typeof token !== "string" ||
    !token ||
    typeof app !== "string" ||
    !app ||
    typeof bundleId !== "string" ||
    !bundleId ||
    !Number.isSafeInteger(expiresAtMs)
  )
    return null
  return { target: { token, app, bundleId, expiresAtMs } }
}

/** A null payload releases the one-use target without writing. */
export function finishDictation(token: string, text: string | null): Promise<boolean> {
  return localTransport.call<boolean>("dictation_finish", { token, text })
}
