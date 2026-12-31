/**
 * What the person changed in the radar's settings, apart from what they only
 * looked at. A page that was open for a while shows old values; saving those
 * back would switch on again a source that was switched off elsewhere.
 */

import { sameValue } from "@/lib/utils/stable-json"
import type {
  RadarScheduleSettings,
  RadarSettings,
} from "@cognia/plugin-contract/types/radar/index"

export interface RadarSettingsEdit extends Partial<Omit<RadarSettings, "schedule">> {
  schedule?: Partial<RadarScheduleSettings>
}

function changed<T extends object>(from: T | undefined, to: T | undefined): Partial<T> {
  const keys = [...new Set([...Object.keys(from ?? {}), ...Object.keys(to ?? {})])] as (keyof T)[]
  return Object.fromEntries(
    keys.filter((key) => !sameValue(from?.[key], to?.[key])).map((key) => [key, to?.[key]])
  ) as Partial<T>
}

/** The edit that takes `saved` to `draft`; empty when nothing was changed. */
export function radarSettingsEdit(saved: RadarSettings, draft: RadarSettings): RadarSettingsEdit {
  const { schedule: savedSchedule, externalSources: savedSources, ...savedRest } = saved
  const { schedule, externalSources, ...rest } = draft
  const scheduleEdit = changed(savedSchedule, schedule)
  const sourcesEdit = changed(savedSources, externalSources)
  return {
    ...changed(savedRest, rest),
    ...(Object.keys(scheduleEdit).length > 0 ? { schedule: scheduleEdit } : {}),
    ...(Object.keys(sourcesEdit).length > 0 ? { externalSources: sourcesEdit } : {}),
  }
}

export function applyRadarEdit(
  settings: RadarSettings,
  { schedule, externalSources, ...rest }: RadarSettingsEdit
): RadarSettings {
  return {
    ...settings,
    ...rest,
    ...(schedule ? { schedule: { mode: "off", ...settings.schedule, ...schedule } } : {}),
    ...(externalSources
      ? { externalSources: { ...settings.externalSources, ...externalSources } }
      : {}),
  }
}
