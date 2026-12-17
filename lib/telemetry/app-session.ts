/**
 * App-session telemetry: the launch event and the screen-view projection.
 *
 * Kept out of the React initializer so both halves are unit-testable without a
 * renderer, and so a non-React shell (the CLI bridge, the headless Node backend) can
 * reuse the same route sanitiser if it ever reports navigation.
 */

import { trackEvent, trackEventDelivery } from "@/lib/telemetry/events/track-event"

export const APP_LAUNCH_STORAGE_KEY = "cognia-telemetry-first-launch-at"

import { toReportableRoute } from "./reportable-route"
export { toReportableRoute } from "./reportable-route"

interface LaunchStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

function readFirstLaunchSeen(storage: LaunchStorage | undefined): boolean | null {
  if (!storage) return null
  try {
    return Boolean(storage.getItem(APP_LAUNCH_STORAGE_KEY))
  } catch {
    // A storage failure must never suppress the launch event itself.
    return null
  }
}

function recordFirstLaunch(storage: LaunchStorage | undefined, now: number): void {
  if (!storage) return
  try {
    if (!storage.getItem(APP_LAUNCH_STORAGE_KEY)) {
      storage.setItem(APP_LAUNCH_STORAGE_KEY, String(now))
    }
  } catch {
    // Best effort: never fail launch tracking if storage rejects writes.
  }
}

/**
 * True the first time this install ever launches, so an activation funnel can
 * separate new installs from returning ones without a person profile.
 *
 * Reads *and stamps* in one call: the flag is only meaningful once.
 */
export function consumeFirstLaunchFlag(storage: LaunchStorage | undefined, now: number): boolean {
  const seen = readFirstLaunchSeen(storage)
  if (seen !== false) return false
  recordFirstLaunch(storage, now)
  return true
}

export interface AppLaunchContext {
  runtime: string
  appVersion: string
  locale: string
  storage?: LaunchStorage
  now?: () => number
}

export async function trackAppLaunched(context: AppLaunchContext): Promise<boolean> {
  const now = (context.now ?? Date.now)()
  // Do not consume the first-launch marker while telemetry is opted out or
  // blocked (WTA-10): the first launch that is actually authorized carries
  // `firstLaunch: true` so the installation can enter the first-observed
  // activation cohort. Flush immediately to minimize the reload/multi-tab race
  // window, and stamp on `sampled-out` too so fractional sampling does not
  // repeatedly re-roll `firstLaunch: true` and bias cohort counts.
  const firstLaunch = readFirstLaunchSeen(context.storage) === false
  const delivery = await trackEventDelivery(
    "app.launched",
    {
      runtime: context.runtime,
      appVersion: context.appVersion,
      locale: context.locale,
      firstLaunch,
    },
    { flushImmediately: true }
  )
  const delivered = delivery.delivered.length > 0
  if (firstLaunch && (delivered || delivery.skippedReason === "sampled-out")) {
    recordFirstLaunch(context.storage, now)
  }
  return delivered
}

export function trackScreenViewed(pathname: string | null | undefined): Promise<boolean> {
  return trackEvent("app.screen.viewed", { route: toReportableRoute(pathname) })
}
