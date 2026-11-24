/**
 * Headless registrations for the boot initializers (ADR-0059 T-A7..A10).
 *
 * Each entry mirrors one provider/initializer effect body 1:1 — the desktop
 * components keep their own effects (thin, unchanged); the brain starts the
 * same lib calls here. Deliberately NOT included:
 *
 * - `initDesktopEventTrigger` (workflow runtime) — the desktop UIA watcher
 *   does not exist in cognia-server. (`installTriggerBridge` now rides the
 *   events WS — see ./workflow-trigger-bridge.ts.)
 * - `initCaptureEventTrigger` — content capture's only producer is the desktop
 *   capture bubble, a user-confirmation component. The subscription would
 *   mount fine here and never fire, so its absence is a statement rather than
 *   an omission.
 *
 * `initPetEventTrigger` and `initIssueEventTrigger` were absent for neither
 * reason: the pet and the tracker both run on the brain, so both were dormant
 * there. They are mounted below.
 * - `subscription-initializer` — keyed to the interactive account unlock and
 *   uses toast i18n; the brain's provider creds arrive via the `claude_set_*`
 *   arms instead (R7).
 */
import { registerHeadlessRuntime } from "../registry"
import { personChatCapability } from "../person-chat"

// ── A7: scheduler ───────────────────────────────────────────────────────────

registerHeadlessRuntime({
  name: "scheduler",
  criticality: "required",
  hosts: ["brain"],
  start: async () => {
    const [{ useSchedulerStore }, { stopSchedulerSystem }, { installExecutionEventBridge }] =
      await Promise.all([
        import("@/stores/scheduler"),
        import("@/lib/scheduler"),
        import("@/lib/execution/event-bridge"),
      ])
    const teardownBridge = installExecutionEventBridge()
    try {
      await useSchedulerStore.getState().initialize()
      useSchedulerStore.getState().setSchedulerStatus("running")
    } catch (error) {
      teardownBridge()
      stopSchedulerSystem()
      useSchedulerStore.getState().setSchedulerStatus("stopped")
      throw error
    }
    return () => {
      teardownBridge()
      stopSchedulerSystem()
      useSchedulerStore.getState().setSchedulerStatus("stopped")
    }
  },
})

// ── A7: workflow runtime (TS-hook triggers + trigger sync + resume) ─────────

// A failed start cannot return its teardown to the registry. Keep unfinished
// cleanup here so another start cannot install over partially live resources.
let pendingWorkflowCleanup: (() => Promise<void>) | undefined

registerHeadlessRuntime({
  name: "workflow-runtime",
  criticality: "required",
  hosts: ["brain"],
  start: async (ctx) => {
    await pendingWorkflowCleanup?.()
    // Composition root for the brain: install the Agent Team's workflow node
    // implementations before any trigger or resumed run (ADR-0217).
    const [{ installTeamWorkflowNodeRuntime }, { installPlanRunRecovery }] = await Promise.all([
      import("@/lib/squads/workflow-nodes/install"),
      import("@/lib/workflow/nodes/plans/run-recovery"),
    ])
    installTeamWorkflowNodeRuntime()
    // A crashed plan run continues through its plan, which settles with it.
    const uninstallPlanRunRecovery = installPlanRunRecovery()
    const [
      { initTriggerSubscriptions, disposeTriggerSubscriptions },
      { initPetEventTrigger, disposePetEventTrigger },
      { initIssueEventTrigger, disposeIssueEventTrigger },
      { initPlanEventTrigger, disposePlanEventTrigger },
      { initMemoryWrittenTrigger, disposeMemoryWrittenTrigger },
      { reconcileWorkflowTriggerRegistrations },
      { resumeInFlightRuns },
      { initPluginTriggerLifecycle, disposePluginTriggerLifecycle },
      { reconcilePendingGoalVerifications },
      { registerScheduleHandoffDelivery },
      { installHostDispatchRuntime },
      { registerThreadHandoffDelivery },
    ] = await Promise.all([
      import("@/lib/workflow/runtime/trigger-subscriptions"),
      import("@/lib/pet/workflow-trigger"),
      import("@/lib/workflow/runtime/issue-event-trigger"),
      import("@/lib/workflow/runtime/plan-event-trigger"),
      import("@/lib/workflow/runtime/memory-written-trigger"),
      import("@/lib/workflow/runtime/reconcile-trigger-registrations"),
      import("@/lib/workflow/runtime/resume-controller"),
      import("@/lib/workflow/triggers/lifecycle"),
      import("@/lib/goal/verification"),
      import("@/lib/workflow/runtime/schedule-handoff-delivery"),
      import("@/lib/placement/host-dispatch-runtime"),
      import("@/lib/thread-handoff/delivery"),
    ])

    const cleanups: Array<() => void | Promise<void>> = []
    const stop = async () => {
      const errors: unknown[] = []
      for (let index = cleanups.length - 1; index >= 0; index -= 1) {
        try {
          await cleanups[index]()
          cleanups.splice(index, 1)
        } catch (error) {
          errors.push(error)
        }
      }
      if (errors.length) throw new AggregateError(errors, "workflow runtime cleanup failed")
      if (pendingWorkflowCleanup === stop) pendingWorkflowCleanup = undefined
    }
    pendingWorkflowCleanup = stop
    try {
      cleanups.push(uninstallPlanRunRecovery)
      cleanups.push(registerScheduleHandoffDelivery())
      cleanups.push(registerThreadHandoffDelivery())
      const hostDispatchRuntime = installHostDispatchRuntime({ accountId: ctx.localAccountId })
      cleanups.push(() => hostDispatchRuntime.stop())
      cleanups.push(disposeTriggerSubscriptions)
      initTriggerSubscriptions()
      cleanups.push(disposePetEventTrigger)
      initPetEventTrigger()
      cleanups.push(disposeIssueEventTrigger)
      initIssueEventTrigger()
      cleanups.push(disposePlanEventTrigger)
      initPlanEventTrigger()
      cleanups.push(disposeMemoryWrittenTrigger)
      initMemoryWrittenTrigger()
      cleanups.push(disposePluginTriggerLifecycle)
      initPluginTriggerLifecycle()
      try {
        await reconcileWorkflowTriggerRegistrations({ log: ctx.log })
      } catch (error) {
        ctx.log(
          "warn",
          `workflow trigger sync failed: ${error instanceof Error ? error.message : String(error)}`
        )
      }
      try {
        // Dispatches the replays and returns; the runtime's start must not wait
        // for a resumed run that may block on a human for hours.
        const resumeStop = new AbortController()
        cleanups.push(() => resumeStop.abort())
        const { settled, ...summary } = await resumeInFlightRuns({ signal: resumeStop.signal })
        if (summary.held) {
          ctx.log("info", "workflow resume: held until boot replays may run")
        } else if (summary.attempted > 0) {
          ctx.log("info", `workflow resume: ${JSON.stringify(summary)}`)
          void settled.then((outcome) =>
            ctx.log("info", `workflow resume settled: ${JSON.stringify(outcome)}`)
          )
        }
      } catch (error) {
        ctx.log(
          "warn",
          `workflow resume failed: ${error instanceof Error ? error.message : String(error)}`
        )
      }
      await reconcilePendingGoalVerifications().catch((error) =>
        ctx.log(
          "warn",
          `goal verification reconcile failed: ${error instanceof Error ? error.message : String(error)}`
        )
      )
      return stop
    } catch (error) {
      await stop().catch((cleanupError) => ctx.log("warn", String(cleanupError)))
      throw error
    }
  },
})

// ── Workflow run lease handoff on graceful brain shutdown ─────────────────

registerHeadlessRuntime({
  name: "workflow-exit-lease-release",
  criticality: "required",
  hosts: ["brain"],
  start: async () => {
    const { installExitLeaseRelease, releaseHeldLeasesForExit } =
      await import("@/lib/workflow/runtime/exit-lease-release")
    // The installer owns pagehide/Tauri close events on desktop. In Node it is
    // intentionally inert; `serveCommand` turns SIGINT/SIGTERM into the
    // registry teardown below, which is the brain's equivalent lifecycle seam.
    const disposeDesktopSignals =
      typeof window !== "undefined" && typeof window.addEventListener === "function"
        ? installExitLeaseRelease()
        : () => undefined
    return async () => {
      disposeDesktopSignals()
      await releaseHeldLeasesForExit()
    }
  },
})

// ── A9: agent team runtime (squad bootstrap) ────────────────────────────────
// Declared by the `squads` module manifest (`lib/squads/module.ts`) since
// ADR-0250 §14 M2, and registered from it by `./modules.ts`.

// ── A10: external-agent rehydrate (ACP clients route via the transport seam)

registerHeadlessRuntime({
  name: "external-agent",
  criticality: "required",
  hosts: ["brain"],
  start: async () => {
    const [
      { startExternalAgentRehydration },
      { setAcpDynamicMcpHostController },
      { createAcpDynamicMcpHostController },
    ] = await Promise.all([
      import("@/lib/ai/agent/external/session/rehydrate"),
      import("@/lib/ai/agent/external/integrations/acp"),
      import("@/lib/ai/agent/external/runtimes/acp/acp-dynamic-mcp-controller"),
    ])
    setAcpDynamicMcpHostController(createAcpDynamicMcpHostController())
    const stopRehydration = startExternalAgentRehydration()
    return async () => {
      setAcpDynamicMcpHostController(undefined)
      await stopRehydration?.()
    }
  },
})

// ── A9: automation policy hydration ─────────────────────────────────────────

registerHeadlessRuntime({
  name: "automation-policy",
  criticality: "required",
  hosts: ["brain"],
  start: async () => {
    const { hydrateAutomationPolicy } = await import("@/lib/automation/policy")
    await hydrateAutomationPolicy()
  },
})

// ── A9: retention sweepers ──────────────────────────────────────────────────

registerHeadlessRuntime({
  name: "audit-retention",
  criticality: "optional",
  hosts: ["brain"],
  start: async () => {
    const { startAuditRetentionSweeper } = await import("@/lib/automation/audit-retention")
    return startAuditRetentionSweeper()
  },
})

registerHeadlessRuntime({
  name: "storage-retention",
  criticality: "optional",
  hosts: ["brain"],
  start: async () => {
    const { startStorageRetentionSweeper } = await import("@/lib/storage/retention")
    return startStorageRetentionSweeper()
  },
})

registerHeadlessRuntime({
  name: "template-trust-reconciliation",
  criticality: "required",
  hosts: ["brain"],
  start: async () => {
    const { getTemplateRuntime } = await import("@/lib/templates/runtime")
    await getTemplateRuntime().service.hydrateCatalog()
  },
})

// ── Host network transport for the adapter-based packages ──────────────────
//
// Same seam the desktop mounts via `DesktopNetworkRuntimeInitializer`. The
// brain is not a WebView and has no CSP, so `proxyFetch` degrades to the
// platform `fetch` here — but leaving the adapters uninstalled would also
// leave `@cognia/rag` logging into a void, and a host that installs the seam
// on one shell and not the other is exactly the drift this registry exists to
// prevent.

registerHeadlessRuntime({
  name: "desktop-network-runtime",
  criticality: "optional",
  hosts: ["brain"],
  start: async () => {
    const { installDesktopNetworkRuntime, __resetDesktopNetworkRuntime } =
      await import("@/lib/network/desktop-network-runtime")
    installDesktopNetworkRuntime()
    return () => __resetDesktopNetworkRuntime()
  },
})

// ── A9: provider-core runtime adapters ──────────────────────────────────────

registerHeadlessRuntime({
  name: "provider-core-runtime",
  criticality: "required",
  hosts: ["brain"],
  start: async () => {
    const [{ setProviderCoreRuntimeAdapters }, { buildProviderCoreRuntimeAdapters }] =
      await Promise.all([
        import("@cognia/provider-core/providers/runtime-adapters"),
        import("@/lib/ai/provider-core-runtime-deps"),
      ])
    setProviderCoreRuntimeAdapters(buildProviderCoreRuntimeAdapters())
  },
})

// ── A9: provider routing runtime adapters ───────────────────────────────────

registerHeadlessRuntime({
  name: "routing-runtime",
  criticality: "required",
  hosts: ["brain"],
  start: async () => {
    const [{ setProviderRoutingRuntimeAdapters }, { buildRoutingRuntimeAdapters }] =
      await Promise.all([
        import("@cognia/provider-routing/runtime-adapters"),
        import("@/lib/ai/routing/runtime-deps"),
      ])
    setProviderRoutingRuntimeAdapters(buildRoutingRuntimeAdapters())
  },
})

// ── A9: crash-recovery + cost housekeeping ──────────────────────────────────

registerHeadlessRuntime({
  name: "background-task",
  criticality: "required",
  hosts: ["brain"],
  start: async () => {
    const { startBackgroundTaskRecovery } = await import("@/lib/background-tasks/redispatch")
    return startBackgroundTaskRecovery()
  },
})

registerHeadlessRuntime({
  name: "provider-cost-mirror",
  criticality: "optional",
  hosts: ["brain"],
  start: async () => {
    const [{ getTodaysCostByProvider, localDayString }, store] = await Promise.all([
      import("@/lib/db/provider-cost-daily"),
      import("@/stores/settings/provider-cost-mirror-store"),
    ])
    // Same best-effort semantics as the desktop initializer.
    await getTodaysCostByProvider()
      .then((totals) =>
        store.useProviderCostMirrorStore.getState().hydrate(totals, localDayString())
      )
      .catch(() => {})
    // The storage-retention runtime owns the atomic daily usage/cost prune.
  },
})

// ── ADR-0123: durable work submission recovery ──────────────────────────────
//
// The brain previously had NO stranded-run reconciliation: the renderer mounts
// `recoverStaleDirectChatExecutionRuns` in two initializers, and nothing
// mirrored it here. A headless host that died mid-turn left its work untouched.

registerHeadlessRuntime({
  name: "work-submission-outbox",
  criticality: "required",
  hosts: ["brain", "person-brain"],
  start: async (ctx) => {
    if (ctx.host === "person-brain") {
      if (personChatCapability().chat !== "tool-less") return () => {}
      // Terminal listener only: no stored execution replay, workers or plugins.
      // getDb() is this process's own account DB; Host SSE filters session ownership.
      const { startWorkSubmissionTerminalEvents } =
        await import("@/lib/work-submission/terminal-events")
      return startWorkSubmissionTerminalEvents({
        onError: (error) => ctx.log("error", `person chat write-back failed: ${String(error)}`),
      })
    }
    const { startHeadlessWorkOutbox } = await import("@/lib/work-submission/bootstrap")
    return startHeadlessWorkOutbox()
  },
})
