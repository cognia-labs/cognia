/**
 * What a home surface draws from a glance snapshot (ADR-0225 §9, ADR-0270
 * amendment A3): which modules have something to say right now, and the
 * desktop welcome's summary counts.
 *
 * The phone's home screen and the desktop's rich welcome share the quiet rule,
 * so a module disappears from both for the same reason. The tray panel and the
 * phone's Glance drawer show every visible module, quiet or not.
 */

import { nextStartStep } from "./build-start"
import type { GlanceModuleOrigin } from "./remote/phone-view"
import type { GlanceFleetSlice, GlanceSnapshotV1 } from "./snapshot"
import type { GlanceLayoutEntry } from "@/types/glance/layout"

/**
 * Whether a module has something to say on a home surface right now. Fleet
 * speaks only while something is running, waiting or failed; usage, activity
 * and recents only once there is some; the quick module only with shortcuts
 * (the welcome never shows it, so it passes none); Get started only while a
 * step is left. Everything else always speaks. `origin` is where the module's data came from when not from this
 * device: a phone's Fleet is quiet while its desktop cannot supply it.
 */
export function speaksOnHome(
  entry: GlanceLayoutEntry,
  snapshot: GlanceSnapshotV1,
  shortcuts: readonly string[],
  origin: GlanceModuleOrigin | null
): boolean {
  if (entry.id === "fleet") {
    const fleet = snapshot.fleet
    if (!fleet || origin?.kind === "unavailable") return false
    const { counts, workflows } = fleet
    return counts.working + counts.awaiting + counts.failed + workflows.running > 0
  }
  if (entry.id === "quick") return shortcuts.length > 0
  // A fresh device has no usage, activity or conversations yet. Three columns
  // of zeros, an empty heatmap and "No recent conversations" would be most of
  // its home; the modules join it with the first turn.
  if (entry.id === "usage") return (snapshot.usage?.month.turns ?? 0) > 0
  if (entry.id === "activity") return (snapshot.activity?.activeDays ?? 0) > 0
  if (entry.id === "recents") return (snapshot.recents?.rows.length ?? 0) > 0
  // First steps leave the home once they are all taken (ADR-0270 A3).
  if (entry.id === "start") return snapshot.start ? nextStartStep(snapshot.start) !== null : false
  return true
}

/** The desktop welcome's summary after the date: what needs the user, and what runs. */
export interface HomeFleetSummary {
  /** Awaiting plus failed tasks. */
  needs: number
  /** Working tasks plus running visual workflows. */
  running: number
}

/** The summary's counts, or `null` when there is nothing to report (or no fleet slice yet). */
export function homeFleetSummary(fleet: GlanceFleetSlice | null): HomeFleetSummary | null {
  if (!fleet) return null
  const needs = fleet.counts.awaiting + fleet.counts.failed
  const running = fleet.counts.working + fleet.workflows.running
  return needs + running > 0 ? { needs, running } : null
}
