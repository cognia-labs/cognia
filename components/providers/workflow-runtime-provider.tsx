"use client"

import { useEffect, useRef } from "react"
import { installTriggerBridge } from "@/lib/workflow/runtime/trigger-bridge"
import {
  initPlanEventTrigger,
  disposePlanEventTrigger,
} from "@/lib/workflow/runtime/plan-event-trigger"
import {
  initCaptureEventTrigger,
  disposeCaptureEventTrigger,
} from "@/lib/workflow/runtime/capture-event-trigger"
import {
  initMemoryWrittenTrigger,
  disposeMemoryWrittenTrigger,
} from "@/lib/workflow/runtime/memory-written-trigger"
import {
  initTriggerSubscriptions,
  disposeTriggerSubscriptions,
} from "@/lib/workflow/runtime/trigger-subscriptions"
import {
  initDesktopEventTrigger,
  disposeDesktopEventTrigger,
} from "@/lib/workflow/runtime/desktop-event-trigger"
import {
  disposeIssueEventTrigger,
  initIssueEventTrigger,
} from "@/lib/workflow/runtime/issue-event-trigger"
import { installApprovalNotificationActions } from "@/lib/workflow/runtime/approval-notify"
import { isTauri } from "@/lib/tauri"
import { offerTriggerListenerRetry } from "@/lib/workflow/runtime/trigger-registration-health"
import { reconcileWorkflowTriggerRegistrations } from "@/lib/workflow/runtime/reconcile-trigger-registrations"
import {
  disposePluginTriggerLifecycle,
  initPluginTriggerLifecycle,
} from "@/lib/workflow/triggers/lifecycle"
import { resumeInFlightRuns, watchAbandonedRuns } from "@/lib/workflow/runtime/resume-controller"
import { registerWorkflowCompletionDelivery } from "@/lib/workflow/runtime/workflow-completion-delivery"
import { installTeamWorkflowNodeRuntime } from "@/lib/squads/workflow-nodes/install"
import { installPlanRunRecovery } from "@/lib/workflow/nodes/plans/run-recovery"
import { loggers } from "@cognia/logging"
import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { installHostDispatchRuntime } from "@/lib/placement/host-dispatch-runtime"
import { registerScheduleHandoffDelivery } from "@/lib/workflow/runtime/schedule-handoff-delivery"
import { registerThreadHandoffDelivery } from "@/lib/thread-handoff/delivery"

const log = loggers.scheduler

type Disposer = () => void | Promise<void>

/**
 * Top-level provider that boots the workflow runtime once on mount:
 *
 *   1. `installTriggerBridge()` — listens to Tauri `workflow:trigger` events
 *      emitted by the Rust cron daemon + webhook router and routes them to
 *      the orchestrator.
 *   2. Re-sync every workflow's `trigger.cron` / `trigger.webhook` nodes to
 *      the Rust router on boot — the in-memory registry on the Rust side
 *      starts empty, so the first save after launch would otherwise be the
 *      only event Rust knows about.
 *
 * M2 extends this provider with `initTriggerSubscriptions()` for TS-hook
 * trigger flows (chat, connector inbound, goal completion, terminal command).
 *
 * Web mode: there is no native plane, so the sync loop arms nothing and only
 * records who runs each schedule: the paired Host, or nobody.
 */
export function WorkflowRuntimeProvider({ children }: { children?: React.ReactNode }) {
  const disposersRef = useRef<Disposer[]>([])

  useEffect(() => {
    if (typeof window === "undefined") return

    let cancelled = false
    const startupController = new AbortController()
    const disposers: Disposer[] = []

    // Composition root: the workflow engine runs Agent Team nodes through a
    // port, and this host is where the team implementations are installed
    // (ADR-0217). Before any trigger, deployment or resumed run can start.
    installTeamWorkflowNodeRuntime()
    // A crashed plan run continues through its plan, which settles with it.
    disposers.push(installPlanRunRecovery())

    try {
      const unregisterScheduleHandoff = registerScheduleHandoffDelivery()
      disposers.push(unregisterScheduleHandoff)
      disposers.push(registerWorkflowCompletionDelivery())
      const unregisterThreadHandoff = registerThreadHandoffDelivery()
      disposers.push(unregisterThreadHandoff)
      const hostDispatchRuntime = installHostDispatchRuntime({ accountId: getActiveAccountId() })
      disposers.push(() => hostDispatchRuntime.stop())
      log.info?.("workflow runtime: durable Host dispatch installed")
    } catch (err) {
      log.warn?.("workflow runtime: Host dispatch install failed", {
        error: err instanceof Error ? err.message : String(err),
      })
    }

    void (async () => {
      const installBridge = async () => {
        const triggerDisposer = await installTriggerBridge()
        if (cancelled) {
          triggerDisposer()
          return
        }
        disposers.push(triggerDisposer)
        log.info?.("workflow runtime: trigger bridge installed")
      }
      let bridgeFailed = false
      try {
        await installBridge()
        if (cancelled) return
      } catch (err) {
        bridgeFailed = true
        log.warn?.("workflow runtime: installTriggerBridge failed", {
          error: err instanceof Error ? err.message : String(err),
        })
      }

      try {
        initTriggerSubscriptions()
        disposers.push(() => disposeTriggerSubscriptions())
        log.info?.("workflow runtime: trigger subscriptions initialised")
      } catch (err) {
        log.warn?.("workflow runtime: initTriggerSubscriptions failed", {
          error: err instanceof Error ? err.message : String(err),
        })
      }

      try {
        initPluginTriggerLifecycle()
        disposers.push(() => disposePluginTriggerLifecycle())
        log.info?.("workflow runtime: plugin-trigger lifecycle initialised")
      } catch (err) {
        log.warn?.("workflow runtime: initPluginTriggerLifecycle failed", {
          error: err instanceof Error ? err.message : String(err),
        })
      }

      // Live desktop UI events (trigger.desktop.event) ride the Rust
      // automation backend — Tauri-only; web/Capacitor have no event source.
      if (isTauri()) {
        try {
          initDesktopEventTrigger()
          disposers.push(() => disposeDesktopEventTrigger())
          log.info?.("workflow runtime: desktop-event trigger initialised")
        } catch (err) {
          log.warn?.("workflow runtime: initDesktopEventTrigger failed", {
            error: err instanceof Error ? err.message : String(err),
          })
        }
      }

      // Issue trail events (trigger.issue.event) ride the in-renderer issue
      // event bus. Not Tauri-gated: the tracker runs on web and mobile too.
      try {
        initIssueEventTrigger()
        disposers.push(() => disposeIssueEventTrigger())
        log.info?.("workflow runtime: issue-event trigger initialised")
      } catch (err) {
        log.warn?.("workflow runtime: initIssueEventTrigger failed", {
          error: err instanceof Error ? err.message : String(err),
        })
      }

      // Plan trail, captured items and long-term memory writes. All three ride
      // in-renderer buses, so none is Tauri-gated. `trigger.capture.item` only
      // ever fires on the desktop in practice, because the capture bubble is
      // its only producer, and mounting the subscription elsewhere costs a Set.
      for (const [name, init, dispose] of [
        ["plan-event", initPlanEventTrigger, disposePlanEventTrigger],
        ["capture-event", initCaptureEventTrigger, disposeCaptureEventTrigger],
        ["memory-written", initMemoryWrittenTrigger, disposeMemoryWrittenTrigger],
      ] as const) {
        try {
          init()
          disposers.push(() => dispose())
          log.info?.(`workflow runtime: ${name} trigger initialised`)
        } catch (err) {
          log.warn?.(`workflow runtime: init ${name} trigger failed`, {
            error: err instanceof Error ? err.message : String(err),
          })
        }
      }

      // Approval-gate notification actions (ADR 0061 P2) — the Approve /
      // Reject buttons on `action.approval.request` notification rows.
      // Not Tauri-gated: the notification center resolves approvals on web
      // too (companion fan-out inside the notifier is Tauri-gated itself).
      try {
        disposers.push(installApprovalNotificationActions())
        log.info?.("workflow runtime: approval notification actions installed")
      } catch (err) {
        log.warn?.("workflow runtime: installApprovalNotificationActions failed", {
          error: err instanceof Error ? err.message : String(err),
        })
      }

      try {
        await reconcileWorkflowTriggerRegistrations({
          signal: startupController.signal,
          log: (level, message) => log[level]?.(message),
        })
      } catch (err) {
        log.warn?.("workflow runtime: initial trigger sync failed", {
          error: err instanceof Error ? err.message : String(err),
        })
      }
      // The Scheduler shows the failure; the next registration subscribes again.
      if (bridgeFailed && !cancelled) disposers.push(offerTriggerListenerRetry(installBridge))

      // Continue the runs a crash, a reload or a closed tab left unfinished:
      // every run on a Host, and on the web and phones the ones started there.
      // Runs AFTER trigger sync so a resumed run sees a fully wired runtime.
      try {
        if (!cancelled) {
          disposers.push(watchAbandonedRuns({ signal: startupController.signal }))
          // Returns once the replays are dispatched; a resumed run that waits
          // on a human must not hold the rest of the runtime's startup.
          const { settled, ...summary } = await resumeInFlightRuns({
            signal: startupController.signal,
          })
          if (summary.held) {
            log.info?.("workflow runtime: in-flight runs wait until boot replays may run")
          } else if (summary.attempted > 0) {
            log.info?.("workflow runtime: resuming in-flight runs", { ...summary })
            void settled.then((outcome) =>
              log.info?.("workflow runtime: resumed runs settled", { ...outcome })
            )
          }
        }
      } catch (err) {
        log.warn?.("workflow runtime: resumeInFlightRuns failed", {
          error: err instanceof Error ? err.message : String(err),
        })
      }

      if (!cancelled) {
        disposersRef.current = disposers
      }
    })()

    return () => {
      cancelled = true
      startupController.abort()
      const pending = [...disposersRef.current].reverse()
      disposersRef.current = []
      for (const d of pending) {
        try {
          void d()
        } catch (err) {
          log.warn?.("workflow runtime: disposer threw", {
            error: err instanceof Error ? err.message : String(err),
          })
        }
      }
      // Also unwind any disposers collected before the ref was assigned.
      const collected = [...disposers].reverse()
      for (const d of collected) {
        if (pending.includes(d)) continue
        try {
          void d()
        } catch {
          // best-effort
        }
      }
    }
  }, [])

  return <>{children}</>
}
