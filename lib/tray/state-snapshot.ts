// Reactive `TrayStateSnapshot` for the sync hook. Combines:
//
//   - `useChatStore`        → chat.streaming, chat.hasActiveSession
//   - Dexie `goals` table   → goal.active, goal.paused (via `useLiveQuery`;
//                              transitions fired by the goal runtime's
//                              pause/resume/stop paths in
//                              `lib/goal/runtime.ts` write to IndexedDB and
//                              automatically wake us up)
//   - `automation:event` /  → automation.running (true while calls are let
//     `automation:kill-switch`  through within ACTIVITY_WINDOW_MS),
//                              automation.armed (false from a stop until a
//                              call is let through again)
//   - navigator             → platform.os
//
// Anything that observably changes drives the sync hook to push a fresh DTO
// to Rust. The fallback `defaultSnapshot()` lives in `sync.ts` for tests
// that don't mount a provider tree.

"use client"

import { useEffect, useMemo, useState, useSyncExternalStore } from "react"
import { listen } from "@tauri-apps/api/event"
import { useLiveQuery } from "dexie-react-hooks"
import { useChatStore } from "@/stores/chat"
import { aggregateRunState } from "@/lib/chat/aggregate-run-state"
import { getOpenGoalForSession } from "@/lib/db/goals"
import { APP_VERSION } from "@/lib/app-version"
import type { AuditDecision } from "@/lib/automation/client"
import { isAutostartEnabled } from "@/lib/tauri/autostart"
import { isTauri } from "@/lib/tauri"
import { safeUnlisten } from "@/lib/tauri/safe-unlisten"
import { isMainAppWindow } from "@/lib/platform/window-role"
import { detectDesktopOsFamily } from "@/lib/platform/os"
import { readTopic, subscribeTopic } from "@/lib/runtime/topics"
import type { PetStatusTopic } from "@/types/pet/topics"

import { onAutostartChanged } from "./autostart-control"
import { useTrayStore } from "./store"
import { titleNeedsQuota } from "./title-format"
import { useTrayUsage } from "./usage"
import type { TrayStateSnapshot } from "./types"

const ACTIVITY_WINDOW_MS = 8_000

function detectOs(): TrayStateSnapshot["platform"]["os"] {
  return detectDesktopOsFamily()
}

const subscribePetStatus = (onChange: () => void) => subscribeTopic("pet.status", onChange)
const readPetStatus = () => readTopic("pet.status")

/**
 * The pet's tray state from its `pet.status` topic (ADR-0250 §14, ADR-0273).
 * `null` while the pet is off or does not publish in this window. The topic
 * carries only a running do not disturb and is published again when it ends,
 * so the tick clears on its own.
 */
function snapshotPetState(status: PetStatusTopic | undefined): TrayStateSnapshot["pet"] {
  if (!status?.enabled) return null
  return {
    enabled: true,
    figureVisible: status.figureVisible,
    doNotDisturb: status.dndUntil !== null,
  }
}

interface AutomationState {
  running: boolean
  armed: boolean
}

export function useTrayStateSnapshot(): TrayStateSnapshot {
  // Deliberately NOT `s.status`: that is the focused slice projected onto the
  // store top level, so the tray called the app idle whenever the conversation
  // on screen was idle and two others were streaming.
  const sessions = useChatStore((s) => s.sessions)
  const activeSessionId = useChatStore((s) => s.activeSessionId)
  const run = useMemo(
    () => aggregateRunState({ sessions, activeSessionId }),
    [sessions, activeSessionId]
  )
  // Reduced to primitives BEFORE the snapshot memo, and the memo depends on
  // these rather than on `run`.
  //
  // `sessions` gets a new identity on every coalesced stream frame (~16ms), so
  // `run` did too, so the snapshot did too — and `useSyncTrayToRust` debounces
  // its push by 150ms, clearing and re-arming the timer on each snapshot
  // change. The timer therefore never fired while anything was streaming: the
  // tray menu froze for the whole turn, and the "N conversations running" row
  // this very snapshot feeds was the one thing that could never appear. Three
  // primitives change only when the tray's answer changes, so the debounce
  // settles.
  const chatStreaming = run.streaming > 0
  const chatAwaitingApproval = run.awaitingApproval > 0
  const chatActiveCount = run.active

  // Live goal subscription via Dexie's `useLiveQuery` — fires on every
  // pause / resume / stop / preempt the goal runtime writes to IndexedDB.
  // Returns the most recent open (non-terminal) goal for the session, or
  // `null` when there's no active session yet.
  const openGoal = useLiveQuery(
    async () => (activeSessionId ? ((await getOpenGoalForSession(activeSessionId)) ?? null) : null),
    [activeSessionId],
    null
  )
  const goal = useMemo(
    () => ({
      active: openGoal?.status === "active",
      paused: openGoal?.status === "paused",
      // Redacted objective only — the tray is an OS surface (screenshot-able),
      // so the raw objective never leaks here.
      title: openGoal?.safeObjective,
    }),
    [openGoal?.status, openGoal?.safeObjective]
  )

  // The desktop pet, from its `pet.status` topic, which gates itself on
  // `PetSettings.enabled`. Read straight off the topic bus: a `lib/` hook does
  // not import `hooks/`.
  const petStatus = useSyncExternalStore(subscribePetStatus, readPetStatus, readPetStatus)
  const pet = useMemo(() => snapshotPetState(petStatus), [petStatus])

  // OS launch-at-login state. Read once on mount, then kept fresh by the
  // native wrapper's broadcasts, including settings and host-mode writes.
  const [autostart, setAutostart] = useState(false)
  useEffect(() => {
    // Least-privilege pet windows are not granted `autostart:allow-is-enabled`
    // (see `src-tauri/capabilities/pet.json`); reading it there only warns.
    if (!isTauri() || !isMainAppWindow()) return
    let cancelled = false
    let revision = 0
    const refresh = () => {
      const request = ++revision
      void isAutostartEnabled()
        .then((on) => {
          if (!cancelled && request === revision) setAutostart(on)
        })
        .catch((err: unknown) => console.warn("tray autostart read failed", err))
    }
    const off = onAutostartChanged((on) => {
      revision++
      if (!cancelled) setAutostart(on)
    })
    refresh()
    window.addEventListener("focus", refresh)
    return () => {
      cancelled = true
      off()
      window.removeEventListener("focus", refresh)
    }
  }, [])

  const [automation, setAutomation] = useState<AutomationState>({
    running: false,
    armed: true,
  })
  useEffect(() => {
    if (!isTauri()) return
    let cancelled = false
    let activityTimer: ReturnType<typeof setTimeout> | null = null
    const offHandles: Array<() => void> = []

    function markRunning() {
      if (cancelled) return
      setAutomation((prev) => (prev.running && prev.armed ? prev : { running: true, armed: true }))
      if (activityTimer) clearTimeout(activityTimer)
      activityTimer = setTimeout(() => {
        if (cancelled) return
        setAutomation((prev) => ({ ...prev, running: false }))
      }, ACTIVITY_WINDOW_MS)
    }

    void listen<{ decision?: AuditDecision } | null>("automation:event", (event) => {
      // A stopped engine keeps reporting the calls it refuses.
      if (event.payload?.decision !== "deny") markRunning()
    }).then((off) => {
      if (cancelled) safeUnlisten(off)
      else offHandles.push(off)
    })
    void listen("automation:consent-request", markRunning).then((off) => {
      if (cancelled) safeUnlisten(off)
      else offHandles.push(off)
    })
    void listen("automation:kill-switch", () => {
      if (cancelled) return
      setAutomation({ running: false, armed: false })
    }).then((off) => {
      if (cancelled) safeUnlisten(off)
      else offHandles.push(off)
    })

    return () => {
      cancelled = true
      if (activityTimer) clearTimeout(activityTimer)
      for (const off of offHandles) safeUnlisten(off)
    }
  }, [])

  // Subscription-quota glance. Fetching is gated on some usage surface being
  // enabled (menu section / tooltip suffix / taskbar mode) so idle installs
  // never poll provider usage endpoints; the hook itself no-ops outside Tauri.
  const display = useTrayStore((s) => s.display)
  // A title only needs the quota feed when one of its fields is quota; its
  // other fields have feeds of their own (`lib/tray/title.ts`).
  const usageEnabled =
    isTauri() &&
    isMainAppWindow() &&
    (display.showUsageInMenu ||
      display.showUsageInTooltip ||
      display.taskbarUsageMode === "iconBadge" ||
      (display.taskbarUsageMode === "title" && titleNeedsQuota(display.titleFields)))
  const usageData = useTrayUsage(usageEnabled, display.usageRefreshMinutes, display)
  const usage = useMemo(
    () => (usageData ? { ...usageData, selectedKey: display.usageAccountKey } : null),
    [usageData, display.usageAccountKey]
  )

  // Memoised, because the snapshot's IDENTITY is load-bearing downstream.
  //
  // `usePluginQuickActions` memoises on it, `useGlobalSearchContext` memoises
  // on that, and `useGlobalSearch` keys its query effect on the resulting
  // context. Returning a fresh literal every render therefore invalidated that
  // whole chain on every render, and since the effect sets state, each run
  // scheduled the next one: ⌘K search died with "Maximum update depth
  // exceeded" as soon as a query was typed. The tray's own sync hook was
  // pushing a redundant DTO to Rust on every render for the same reason.
  return useMemo(
    () => ({
      goal,
      automation,
      chat: {
        streaming: chatStreaming,
        hasActiveSession: !!activeSessionId,
        awaitingApproval: chatAwaitingApproval,
        activeCount: chatActiveCount,
      },
      platform: { os: detectOs() },
      app: { autostart, version: APP_VERSION },
      pet,
      usage,
    }),
    [
      goal,
      automation,
      chatStreaming,
      chatAwaitingApproval,
      chatActiveCount,
      activeSessionId,
      autostart,
      pet,
      usage,
    ]
  )
}
