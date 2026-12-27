/**
 * The one place that starts and stops the desktop selection toolbar.
 *
 * Settings, the boot restore and the exclusion lists all change the same native
 * monitor. Going through this queue keeps them in the order the user acted: a
 * boot restore that was waiting for the app never undoes a later "off", and the
 * native side always runs with the lists that were saved.
 */

import {
  SELECTION_TOOLBAR_ACTIVE_MODE_PREF,
  SELECTION_TOOLBAR_DISABLED_APPS_PREF,
  SELECTION_TOOLBAR_DISABLED_SITES_PREF,
  SELECTION_TOOLBAR_MODE_PREF,
  startSelectionToolbar,
  stopSelectionToolbar,
  type SelectionToolbarStatus,
} from "@/lib/tauri/selection-toolbar"
import { readPref, writePref } from "@/lib/tauri/store"

import { parseSelectionToolbarMode, type SelectionToolbarMode } from "./preferences"

export type ActiveSelectionToolbarMode = Exclude<SelectionToolbarMode, "off">

/** What the user asked for, as saved. The native status says what is happening. */
export interface SelectionToolbarPreferences {
  mode: SelectionToolbarMode
  /** Mode to use when the toolbar is switched on again. */
  activeMode: ActiveSelectionToolbarMode
  disabledApps: string[]
  disabledSites: string[]
}

/**
 * Which half of a change failed. `save` means the choice will not survive a
 * restart; `start`/`stop` mean the native side did not follow it.
 */
export class SelectionToolbarChangeError extends Error {
  constructor(
    readonly step: "save" | "start" | "stop",
    readonly cause: unknown
  ) {
    super(cause instanceof Error ? cause.message : String(cause))
    this.name = "SelectionToolbarChangeError"
  }
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : []
}

/** Read the saved choices. Rejects when they cannot be read. */
export async function readSelectionToolbarPreferences(): Promise<SelectionToolbarPreferences> {
  const [savedMode, savedActiveMode, disabledApps, disabledSites] = await Promise.all([
    readPref(SELECTION_TOOLBAR_MODE_PREF),
    readPref(SELECTION_TOOLBAR_ACTIVE_MODE_PREF),
    readPref(SELECTION_TOOLBAR_DISABLED_APPS_PREF),
    readPref(SELECTION_TOOLBAR_DISABLED_SITES_PREF),
  ])
  const mode = parseSelectionToolbarMode(savedMode)
  const remembered = mode === "off" ? parseSelectionToolbarMode(savedActiveMode) : mode
  return {
    mode,
    activeMode: remembered === "off" ? "automatic" : remembered,
    disabledApps: stringList(disabledApps),
    disabledSites: stringList(disabledSites),
  }
}

let latestIntent = 0
let queue: Promise<unknown> = Promise.resolve()

function enqueue<T>(run: () => Promise<T>): Promise<T> {
  const next = queue.then(run, run)
  queue = next.catch(() => undefined)
  return next
}

async function step<T>(name: SelectionToolbarChangeError["step"], run: () => Promise<T>) {
  try {
    return await run()
  } catch (error) {
    throw new SelectionToolbarChangeError(name, error)
  }
}

async function startFromSaved(mode: ActiveSelectionToolbarMode): Promise<SelectionToolbarStatus> {
  return step("start", async () => {
    const { disabledApps, disabledSites } = await readSelectionToolbarPreferences()
    return startSelectionToolbar({ mode, disabledApps, disabledSites })
  })
}

/**
 * Save the user's choice, then make the native side follow it.
 *
 * The choice is saved first and stays saved when the native half fails, so a
 * stop whose window cleanup timed out does not come back on at the next launch.
 * `off` always reaches the native side, even when it could not be saved.
 * Resolves to null when a newer choice replaced this one before it ran.
 */
export function setSelectionToolbarMode(
  mode: SelectionToolbarMode
): Promise<SelectionToolbarStatus | null> {
  const intent = ++latestIntent
  return enqueue(async () => {
    if (intent !== latestIntent) return null
    if (mode === "off") {
      const [saved, stopped] = await Promise.allSettled([
        writePref(SELECTION_TOOLBAR_MODE_PREF, mode),
        stopSelectionToolbar(),
      ])
      if (stopped.status === "rejected") {
        throw new SelectionToolbarChangeError("stop", stopped.reason)
      }
      if (saved.status === "rejected") throw new SelectionToolbarChangeError("save", saved.reason)
      return stopped.value
    }
    await step("save", async () => {
      await writePref(SELECTION_TOOLBAR_MODE_PREF, mode)
      await writePref(SELECTION_TOOLBAR_ACTIVE_MODE_PREF, mode)
    })
    return startFromSaved(mode)
  })
}

/**
 * Save the given exclusion list, leaving the other one alone, and re-apply both
 * saved lists when the toolbar is on. Resolves to null when nothing was running.
 */
export function saveSelectionToolbarExclusions(change: {
  disabledApps?: readonly string[]
  disabledSites?: readonly string[]
}): Promise<SelectionToolbarStatus | null> {
  return enqueue(async () => {
    const mode = await step("save", async () => {
      if (change.disabledApps) {
        await writePref(SELECTION_TOOLBAR_DISABLED_APPS_PREF, [...change.disabledApps])
      }
      if (change.disabledSites) {
        await writePref(SELECTION_TOOLBAR_DISABLED_SITES_PREF, [...change.disabledSites])
      }
      return (await readSelectionToolbarPreferences()).mode
    })
    return mode === "off" ? null : startFromSaved(mode)
  })
}

/**
 * Start the toolbar the user had on, once `ready` resolves.
 *
 * The saved choice is read again after the wait, and a choice made meanwhile
 * wins. A failed start leaves the choice alone: permission may come back, and
 * Settings shows that the toolbar is not running.
 */
export async function restoreSelectionToolbar(
  ready: () => Promise<void>,
  signal: AbortSignal
): Promise<SelectionToolbarStatus | null> {
  const intent = latestIntent
  if ((await readSelectionToolbarPreferences()).mode === "off") return null
  await ready()
  return enqueue(async () => {
    if (signal.aborted || intent !== latestIntent) return null
    const { mode } = await readSelectionToolbarPreferences()
    return mode === "off" ? null : startFromSaved(mode)
  })
}
