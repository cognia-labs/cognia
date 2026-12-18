/**
 * Does the idle lock actually apply right now? One answer, two readers.
 *
 * `useAutoLockOnIdle` arms the timer and Settings describes it. They used to
 * decide separately: the hook skipped profiles that open without a prompt,
 * overlay windows and development builds, while the account overview read
 * `accountAutoLockMinutes` alone and promised "auto-locks after N min idle"
 * on a remembered profile the hook never locked. Both now ask this module,
 * so the description cannot claim a countdown the hook does not run.
 *
 * `resolveIdleLockPolicy` is pure: every platform fact arrives in the
 * `IdleLockEnvironment`. `currentIdleLockEnvironment` reads the real ones.
 *
 * Why each case leaves the lock off:
 *
 * - `off`: the setting is Never (`accountAutoLockMinutes: 0`, the default).
 * - `no-unlocked-profile`: nothing is open, so there is nothing to lock.
 * - `device-managed` / `remembered-on-device`: the profile reopens itself on
 *   the next reload (`unlocksWithoutPrompt`), so locking it protects nothing.
 *   The stored minutes are kept and apply again once it asks for a password.
 * - `development-build`: `pnpm dev` / `pnpm tauri dev` sit backgrounded
 *   behind an editor, which reads as pure idle. `NEXT_PUBLIC_ACCOUNT_GATE=1`
 *   re-arms it so the lock stays testable.
 * - `secondary-window`: the pet, fleet island and other overlay windows never
 *   see the main window's input, so their own timer would lock the app out
 *   from under someone working in it.
 */

import type { LocalAccountRecord } from "./account-types"
import { isDeviceManagedAccount, unlocksWithoutPrompt } from "./desktop-local-account"
import { isAccountGateForced } from "./dev-auto-unlock"
import { getWindowRole, isSecondaryOverlayRole } from "@/lib/platform/window-role"

export type IdleLockInactiveReason =
  | "off"
  | "no-unlocked-profile"
  | "device-managed"
  | "remembered-on-device"
  | "development-build"
  | "secondary-window"

export type IdleLockPolicy =
  | { applies: true; minutes: number }
  | { applies: false; reason: IdleLockInactiveReason; minutes: number }

/** The platform facts the decision depends on. */
export interface IdleLockEnvironment {
  /** A shipped build, or a development build with the real gate forced on. */
  buildArmsIdleLock: boolean
  /** This webview is a secondary overlay window rather than the main one. */
  secondaryWindow: boolean
  /** Whether the profile opens without a prompt on this device. */
  opensWithoutPrompt: (account: LocalAccountRecord | null) => boolean
}

export interface IdleLockFacts {
  /** `accountAutoLockMinutes`; anything not a positive number is Never. */
  minutes: number
  /** The profile the runtime has open, or `null` while locked. */
  unlockedAccountId: string | null
  /** Its registry record, when the store has it. */
  unlockedAccount: LocalAccountRecord | null
}

/**
 * Is the idle lock meaningful in this build?
 *
 * Written against `process.env` literals so Next's build-time inlining folds
 * the development branch away. `NODE_ENV === "development"` is what `next dev`
 * sets for both `pnpm dev` and `pnpm tauri dev`; every shipped artifact (the
 * static export for the desktop and mobile shells, the E2E build) is
 * `production` and still arms.
 */
export function idleLockArmsInThisBuild(): boolean {
  if (isAccountGateForced()) return true
  return process.env.NODE_ENV !== "development"
}

/** The facts of the window and build this code runs in. */
export function currentIdleLockEnvironment(): IdleLockEnvironment {
  return {
    buildArmsIdleLock: idleLockArmsInThisBuild(),
    secondaryWindow: isSecondaryOverlayRole(getWindowRole()),
    opensWithoutPrompt: unlocksWithoutPrompt,
  }
}

/**
 * The idle lock that is actually in effect, or why there is none.
 *
 * Structural reasons come before the setting, so a remembered profile is
 * named as remembered even while the setting is Never: Settings disables the
 * interval control for it, and the overview says the profile is not locked
 * when idle rather than only that the setting is off. Among them, the
 * profile's own unlock choice comes first because a person can change it from
 * Settings; the build and the window they cannot.
 */
export function resolveIdleLockPolicy(
  facts: IdleLockFacts,
  environment: IdleLockEnvironment
): IdleLockPolicy {
  const minutes = Number.isFinite(facts.minutes) && facts.minutes > 0 ? facts.minutes : 0
  const off = (reason: IdleLockInactiveReason): IdleLockPolicy => ({
    applies: false,
    reason,
    minutes,
  })
  if (!facts.unlockedAccountId) return off("no-unlocked-profile")
  if (environment.opensWithoutPrompt(facts.unlockedAccount)) {
    return off(
      isDeviceManagedAccount(facts.unlockedAccount) ? "device-managed" : "remembered-on-device"
    )
  }
  if (!environment.buildArmsIdleLock) return off("development-build")
  if (environment.secondaryWindow) return off("secondary-window")
  if (minutes <= 0) return off("off")
  return { applies: true, minutes }
}

/** The profile itself opens without a prompt, so an interval would never be used. */
export function idleLockInertForProfile(policy: IdleLockPolicy): boolean {
  return (
    !policy.applies &&
    (policy.reason === "device-managed" || policy.reason === "remembered-on-device")
  )
}
