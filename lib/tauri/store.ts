"use client"

import { LazyStore } from "@tauri-apps/plugin-store"
import { isTauri } from "@/lib/tauri"
import { loggers } from "@cognia/logging"

const tauriLog = loggers.native.child("tauri")

/**
 * Single shared store file for app-level preferences that don't fit in
 * IndexedDB (e.g. last workspace path, autostart pref, tray-on-close flag).
 * Lives next to the app's other data dirs — Tauri picks a per-platform
 * location automatically.
 */
const STORE_FILE = "cognia.store.json"

let cached: LazyStore | null = null

function getStore(): LazyStore | null {
  if (!isTauri()) return null
  if (!cached) cached = new LazyStore(STORE_FILE, { autoSave: true, defaults: {} })
  return cached
}

/**
 * Read a value, rejecting when the store cannot be read. For screens that would
 * otherwise show a failed read as "nothing saved" and let the user overwrite
 * real settings with an empty form.
 */
export async function readPref<T = unknown>(key: string): Promise<T | null> {
  const store = getStore()
  if (!store) return null
  return (await store.get<T>(key)) ?? null
}

/** Write a value, rejecting when it could not be saved. No-op outside Tauri. */
export async function writePref<T>(key: string, value: T): Promise<void> {
  await getStore()?.set(key, value)
}

/** Read a value. Returns null outside Tauri, when the key is missing, or on failure. */
export async function getPref<T = unknown>(key: string): Promise<T | null> {
  try {
    return await readPref<T>(key)
  } catch (err) {
    tauriLog.warn(`store.get(${key}) failed`, { error: err })
    return null
  }
}

/** Write a value, logging instead of rejecting on failure. No-op outside Tauri. */
export async function setPref<T>(key: string, value: T): Promise<void> {
  try {
    await writePref(key, value)
  } catch (err) {
    tauriLog.warn(`store.set(${key}) failed`, { error: err })
  }
}

export async function deletePref(key: string): Promise<void> {
  const store = getStore()
  if (!store) return
  try {
    await store.delete(key)
  } catch (err) {
    tauriLog.warn(`store.delete(${key}) failed`, { error: err })
  }
}

/** Force a flush to disk — `autoSave: true` already does this on each set. */
export async function flushPrefs(): Promise<void> {
  const store = getStore()
  if (!store) return
  try {
    await store.save()
  } catch (err) {
    tauriLog.warn("store.save failed", { error: err })
  }
}
