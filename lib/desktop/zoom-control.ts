"use client"

/**
 * The window's zoom, with one owner.
 *
 * The keyboard shortcuts, the View menu, the layout menu and the settings sync
 * all change it, and `setZoom` is asynchronous. Each used to compute its next
 * level from its own copy of the last one and save on its own clock, so a
 * shortcut followed by a menu click undid itself and a fast double press moved
 * one step. Here a step always counts from the last level asked for, requests
 * reach the webview one at a time with the newest winning, and only a level the
 * webview accepted is shown as reached and saved.
 */

import { useSyncExternalStore } from "react"
import { toast } from "sonner"
import { loggers } from "@cognia/logging"

import { getRuntimeTranslator } from "@/lib/i18n/runtime-translator"
import {
  applyZoom,
  clampZoom,
  DEFAULT_ZOOM,
  formatZoomPercent,
  ZOOM_STEP,
} from "@/lib/tauri/webview-zoom"
import { useSettingsStore } from "@/stores/settings"

const log = loggers.ui

export type ZoomStep = "in" | "out" | "reset"

/** Presses arrive in bursts; the settings row is written once per burst. */
const PERSIST_DELAY_MS = 400

/** The level last asked for, until the saved setting says the same. */
let requested: number | null = null
/** The level the webview last accepted. */
let applied: number | null = null
let draining: Promise<void> | null = null
let persistTimer: ReturnType<typeof setTimeout> | null = null
const listeners = new Set<() => void>()

function setRequested(level: number | null): void {
  if (requested === level) return
  requested = level
  for (const listener of listeners) listener()
}

function savedLevel(): number {
  return clampZoom(useSettingsStore.getState().settings?.webviewZoom ?? DEFAULT_ZOOM)
}

function cancelPersist(): void {
  if (persistTimer !== null) clearTimeout(persistTimer)
  persistTimer = null
}

function schedulePersist(): void {
  cancelPersist()
  persistTimer = setTimeout(() => {
    persistTimer = null
    void persist()
  }, PERSIST_DELAY_MS)
}

async function persist(): Promise<void> {
  const level = requested
  if (level === null) return
  try {
    await useSettingsStore.getState().save({ webviewZoom: level })
    // A step taken while the write was in flight has its own write coming.
    if (requested === level) setRequested(null)
  } catch (err) {
    // The window is at this level; only the next launch would not be.
    log.warn("zoom persist failed", { error: errorText(err) })
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** Hand the webview the newest requested level until it is the one on screen. */
function drain(): Promise<void> {
  draining ??= (async () => {
    try {
      while (requested !== null && requested !== applied) {
        const level = requested
        try {
          applied = await applyZoom(level)
        } catch (err) {
          log.error("zoom was refused", { level, error: errorText(err) })
          if (requested !== level) continue
          setRequested(null)
          await announceRefusal()
          return
        }
      }
      schedulePersist()
    } finally {
      draining = null
    }
  })()
  return draining
}

async function announceRefusal(): Promise<void> {
  const t = await getRuntimeTranslator("desktop.titleBar.layout")
  toast.error(t("zoomFailed", { level: formatZoomPercent(applied ?? savedLevel()) }))
}

/** Zoom one step in or out, or back to 100%. Resolves once it is on screen. */
export function stepZoom(step: ZoomStep): Promise<void> {
  const from = requested ?? savedLevel()
  const next =
    step === "reset" ? DEFAULT_ZOOM : clampZoom(step === "in" ? from + ZOOM_STEP : from - ZOOM_STEP)
  cancelPersist()
  setRequested(next)
  return drain()
}

/**
 * Follow the saved setting: at boot, on an account switch, or when something
 * other than a zoom command wrote it. A step still on its way to the settings
 * row is newer than the row, so it is left alone.
 */
export async function followSavedZoom(level: number): Promise<void> {
  const next = clampZoom(level)
  if (draining || persistTimer !== null || next === applied) return
  setRequested(null)
  try {
    applied = await applyZoom(next)
  } catch (err) {
    log.error("saved zoom was refused", { level: next, error: errorText(err) })
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** The zoom to show: the level asked for last, else the saved one. */
export function useZoomLevel(): number {
  const pending = useSyncExternalStore(
    subscribe,
    () => requested,
    () => null
  )
  const saved = useSettingsStore((s) => s.settings?.webviewZoom)
  return pending ?? clampZoom(saved ?? DEFAULT_ZOOM)
}

/** Test-only: forget every request and what the webview was last given. */
export function __resetZoomControlForTesting(): void {
  cancelPersist()
  requested = null
  applied = null
  draining = null
}
