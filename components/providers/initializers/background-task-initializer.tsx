"use client"
import * as personalSinkHost from "@/lib/execution/personal-sink"

import { useEffect } from "react"
import { useFormatter, useTranslations } from "next-intl"

import { setRendererBackgroundSettleListener } from "@/lib/background-tasks/renderer-subagent-registry"
import {
  onBackgroundJobExpiring,
  onBackgroundJobSettled,
  onBackgroundRunSettled,
  registerBackgroundResultNotifyStrings,
} from "@/hooks/chat/background-result-runtime"
import { startJobSettlementConsumer } from "@/lib/background-tasks/job-settlement-consumer"
import { listBackgroundJobs, listBackgroundJobSettlements } from "@/lib/jobs/background-jobs"
import { listUnconfirmedProcesses } from "@/lib/perf/backend/commands"
import { isTauri, onTauriEvent } from "@/lib/tauri"
import { remoteEventResyncCoordinator } from "@/lib/tauri/resync-coordinator"
import { isRemoteHostActive } from "@/lib/tauri/transport-routing"
import { startBackgroundTaskRecovery } from "@/lib/background-tasks/redispatch"
import { useRuntimeSnapshot } from "@/hooks/use-runtime-snapshot"
import { useAccountStore } from "@/stores/account/account-store"

/**
 * Account-scoped lifecycle for background subagent runs:
 *  1. wire the settle listener (completion re-injection + notifications) and
 *     its localized copy,
 *  2. periodically reconcile expired execution owners to `interrupted`,
 *  3. prune stale settled history (age + cap),
 *  4. opt-in: recover safe interrupted runs through the shared dispatch path,
 *  5. consume background shell and monitor ends (ADR-0249): the supervisor's
 *     events plus reconciliation at start and after missed events, for
 *     whichever supervisor this window reaches (its own, or a paired Host's);
 *     the same consumer says which detached jobs are about to be stopped,
 *  6. say once that the last run of the desktop app left processes running.
 */
export function BackgroundTaskInitializer() {
  const t = useTranslations("desktop.jobCenter.notify")
  const format = useFormatter()
  const accountRevision = useAccountStore((state) => state.accountRevision)
  const { target, vaultState } = useRuntimeSnapshot()
  const targetId = target?.id

  useEffect(() => {
    setRendererBackgroundSettleListener(onBackgroundRunSettled)
    const unregisterStrings = registerBackgroundResultNotifyStrings({
      title: ({ subagentId, status, elapsed }) =>
        status === "done"
          ? t("doneTitle", { subagentId, elapsed })
          : t("failedTitle", { subagentId, elapsed }),
      body: ({ runId }) => t("body", { runId }),
      wakeDeferredTitle: ({ count }) => t("wakeDeferredTitle", { count }),
      wakeDeferredBody: ({ reason }) =>
        reason === "budget"
          ? t("wakeDeferredBodyBudget")
          : t(reason === "age" ? "wakeDeferredBodyAge" : "wakeDeferredBodyCap"),
      jobExpiringTitle: ({ name, expiresAt }) =>
        t("jobExpiringTitle", {
          name,
          time: format.dateTime(expiresAt, { hour: "numeric", minute: "numeric" }),
        }),
      jobExpiringBody: () => t("jobExpiringBody"),
      handoffLostTitle: ({ squadName }) => t("handoffLostTitle", { squadName }),
      handoffLostBody: ({ memberName }) =>
        memberName ? t("handoffLostBodyFor", { memberName }) : t("handoffLostBody"),
    })
    return () => {
      setRendererBackgroundSettleListener(undefined)
      unregisterStrings()
    }
    // `t` is stable per locale; re-registering on locale change is desired.
  }, [t, format])

  useEffect(() => {
    if (vaultState !== "unlocked" || !targetId) return
    let disposed = false
    const stop = startBackgroundTaskRecovery({
      onResumed: async (count) => {
        const { notify } = await import("@/lib/notifications/runtime")
        if (disposed) return
        await notify(
          {
            source: "session",
            level: "info",
            title: t("autoResumed", { count }),
            channels: ["center", "toast"],
            dedupeKey: "background-auto-resume",
          },
          { personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice") }
        )
      },
    })
    return () => {
      disposed = true
      stop()
    }
  }, [accountRevision, targetId, vaultState, t])

  useEffect(() => {
    if (vaultState !== "unlocked" || !isTauri()) return
    let disposed = false
    void (async () => {
      const left = await listUnconfirmedProcesses()
      if (disposed || left.length === 0) return
      const { notify } = await import("@/lib/notifications/runtime")
      if (disposed) return
      const ids = left.map(({ id }) => id).sort()
      await notify(
        {
          source: "session",
          level: "warning",
          title: t("leftProcessesTitle", { count: left.length }),
          body: t("leftProcessesBody"),
          channels: ["center", "toast"],
          dedupeKey: `left-processes:${ids.join()}`,
        },
        { personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice") }
      )
    })().catch((error) => console.warn("looking for processes that were left failed", error))
    return () => {
      disposed = true
    }
  }, [accountRevision, vaultState, t])

  useEffect(() => {
    if (vaultState !== "unlocked" || !targetId) return
    // A web build with no paired Host reaches no supervisor.
    if (!isTauri() && !isRemoteHostActive()) return
    const consumer = startJobSettlementConsumer({
      host: "renderer",
      subscribe: onTauriEvent,
      listSettlements: listBackgroundJobSettlements,
      listJobs: () => listBackgroundJobs(),
      onSettled: onBackgroundJobSettled,
      onExpiring: onBackgroundJobExpiring,
      registerResync: (domain, resolver) =>
        remoteEventResyncCoordinator.register(domain, resolver, { optional: true }),
      warn: (message, error) => console.warn(message, error),
    })
    return () => consumer.stop()
  }, [accountRevision, targetId, vaultState])

  return null
}
