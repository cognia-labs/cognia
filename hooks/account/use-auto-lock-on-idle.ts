"use client"

/**
 * Idle auto-lock for the active local account. THE implementation — there used
 * to be two.
 *
 * `useAutoLock` (called from inside `AccountGate`) and `useAutoLockOnIdle`
 * (mounted as `<AccountAutoLock/>`) both read `accountAutoLockMinutes` and both
 * called `lock()`, so on the desktop two independent timers raced. They did not
 * agree: one refused to lock while a turn was streaming, the other had no such
 * guard — so the guard was defeated and the app could lock in the middle of a
 * run. This is the merge of the two, with the stronger behaviour from each.
 *
 * Correctness notes:
 *
 * - **Wall-clock deadline, not an accumulating `setTimeout`.** A backgrounded or
 *   throttled tab may never fire its timer on schedule; on every visibility or
 *   focus regain we recompute against `Date.now()` and lock immediately if the
 *   idle window has already elapsed — still interrupting a live turn first, so
 *   it records an interrupt instead of being torn down mid-write. Activity
 *   handlers only stamp a timestamp (cheap even under `pointermove`), and the
 *   single armed timer re-arms for the remainder when it finds fresh activity,
 *   so continuous use never churns timers.
 *
 * - **Bounded run deferral.** A streaming or approval-waiting local turn may
 *   delay the first idle deadline by one additional lock window. At the second
 *   deadline the turn is interrupted and the account locks. Interrupt dispatch
 *   gets at most one second before the lock revokes the DEK; a stalled sidecar
 *   must not keep the account open. Every continuation belongs to the initiating
 *   account revision, so it cannot lock a subsequently opened profile.
 *
 * - **Only where an idle lock means something.** Overlay windows, profiles
 *   that open without a prompt (the device-managed workspace, "unlock
 *   automatically on this device") and development builds never arm. That
 *   decision is `resolveIdleLockPolicy` (`lib/accounts/idle-lock-policy.ts`),
 *   which Settings reads too, so the overview never describes a countdown this
 *   hook does not run. Every reason is documented there.
 *
 * - **Not desktop-only.** The earlier `isTauri()` gate was wrong: an ordinary
 *   browser has a real local account backed by the Browser Vault, and locking it
 *   is exactly as meaningful there.
 *
 * The default is Never (`accountAutoLockMinutes: 0` in `lib/db/settings.ts`), so
 * it is inert until the user sets a non-zero timeout in Settings → Account →
 * Security. Rows that persisted the old default of 30 keep it.
 */

import { useEffect, useRef } from "react"

import { currentIdleLockEnvironment, resolveIdleLockPolicy } from "@/lib/accounts/idle-lock-policy"
import { interruptSession } from "@/lib/ai/agent/execution/sidecar-client"
import { useAccountStore } from "@/stores/account/account-store"
import { useChatStore } from "@/stores/chat/chat-store"
import { useSettingsStore } from "@/stores/settings"

const ACTIVITY_EVENTS = ["pointerdown", "keydown", "pointermove", "wheel", "touchstart"] as const
// Sending an interrupt normally only enqueues a sidecar command. Give that
// write a brief grace period, without making the security boundary depend on it.
const INTERRUPT_GRACE_MS = 1_000

export function useAutoLockOnIdle(): void {
  const minutes = useSettingsStore((s) => s.settings?.accountAutoLockMinutes ?? 0)
  const unlockedAccountId = useAccountStore((s) => s.unlockedAccountId)
  const accountRevision = useAccountStore((s) => s.accountRevision)
  const unlockedAccount = useAccountStore(
    (s) => s.accounts?.find((account) => account.id === s.unlockedAccountId) ?? null
  )
  const armed = resolveIdleLockPolicy(
    { minutes, unlockedAccountId, unlockedAccount },
    currentIdleLockEnvironment()
  ).applies
  const lastActivityRef = useRef(0)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    if (typeof window === "undefined") return
    if (!armed) return

    const windowMs = minutes * 60_000
    let disposed = false
    let lockRequested = false
    let lockCommitted = false
    let interruptTimer: ReturnType<typeof setTimeout> | null = null
    let interruptDeadline: number | null = null

    const currentAccount = () => {
      const state = useAccountStore.getState()
      return !disposed &&
        !state.locked &&
        state.unlockedAccountId === unlockedAccountId &&
        state.accountRevision === accountRevision
        ? state
        : null
    }

    const clearTimer = () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current)
        timerRef.current = null
      }
    }

    const clearInterruptTimer = () => {
      if (interruptTimer !== null) clearTimeout(interruptTimer)
      interruptTimer = null
      interruptDeadline = null
    }

    const blockingSessionIds = () =>
      Object.entries(useChatStore.getState().sessions)
        .filter(
          ([, session]) => session.status === "streaming" || session.status === "awaiting_approval"
        )
        .map(([sessionId]) => sessionId)

    const commitLock = () => {
      clearInterruptTimer()
      const state = currentAccount()
      if (!state || lockCommitted) return
      lockCommitted = true
      void Promise.resolve(state.lock()).catch(() => undefined)
    }

    const lockNow = (sessionIds: string[] = []) => {
      if (lockRequested || !currentAccount()) return
      lockRequested = true
      clearTimer()
      if (sessionIds.length === 0) return commitLock()

      interruptDeadline = Date.now() + INTERRUPT_GRACE_MS
      interruptTimer = setTimeout(commitLock, INTERRUPT_GRACE_MS)
      void Promise.allSettled(
        sessionIds.map(async (sessionId) => {
          if (currentAccount()) await interruptSession(sessionId)
        })
      )
        .then(commitLock)
        .catch(() => undefined)
    }

    const arm = () => {
      clearTimer()
      if (!currentAccount()) return
      if (lockRequested) {
        // The grace timer may also have been throttled while backgrounded.
        if (interruptDeadline !== null && Date.now() >= interruptDeadline) commitLock()
        return
      }
      const remaining = windowMs - (Date.now() - lastActivityRef.current)
      if (remaining <= 0) {
        // The deadline passed while we were away, so lock now — but still route
        // through `lockNow` with the live blockers so a running turn gets its
        // interrupt recorded instead of being torn down silently.
        lockNow(blockingSessionIds())
        return
      }
      timerRef.current = setTimeout(onExpire, remaining)
    }

    const onExpire = () => {
      timerRef.current = null
      if (lockRequested || !currentAccount()) return
      // Fresh activity since we armed? Wait out the remainder instead of locking.
      const idleFor = Date.now() - lastActivityRef.current
      const remaining = windowMs - idleFor
      if (remaining > 0) {
        arm()
        return
      }

      const blockers = blockingSessionIds()
      const maximumDeferralRemaining = windowMs * 2 - idleFor
      if (blockers.length > 0 && maximumDeferralRemaining > 0) {
        timerRef.current = setTimeout(onExpire, maximumDeferralRemaining)
        return
      }
      lockNow(blockers)
    }

    const bump = () => {
      lastActivityRef.current = Date.now()
    }

    const onVisibility = () => {
      if (document.visibilityState === "visible") arm()
    }

    lastActivityRef.current = Date.now()
    arm()

    for (const event of ACTIVITY_EVENTS) {
      window.addEventListener(event, bump, { passive: true })
    }
    document.addEventListener("visibilitychange", onVisibility)
    window.addEventListener("focus", onVisibility)

    return () => {
      disposed = true
      clearTimer()
      clearInterruptTimer()
      for (const event of ACTIVITY_EVENTS) {
        window.removeEventListener(event, bump)
      }
      document.removeEventListener("visibilitychange", onVisibility)
      window.removeEventListener("focus", onVisibility)
    }
  }, [minutes, unlockedAccountId, accountRevision, armed])
}
