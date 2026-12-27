"use client"

/**
 * Settings → Network Proxy → General: where the saved policy is actually in
 * effect.
 *
 * "The setting was saved" and "every part of the app now uses it" are two
 * facts. Native HTTP/WebSocket clients read the live policy per connection, so
 * they follow a change on their next connection. A process that was started
 * earlier carries the policy in its environment until it is replaced.
 * `proxy_apply` stops the agent runtime (the sidecar) when it is idle; when a
 * turn was running it is kept, and this panel says so and offers an explicit
 * restart instead of cutting the turn off silently. Background jobs and plugin
 * processes are somebody's running work, so they are only counted here.
 *
 * Reads `proxy_get_active` (sanitized: no credentials, no URL). Renders
 * nothing where there is no native Host to ask (web, secondary windows), which
 * `getProxyRuntimeStatus` signals by omitting `applications`.
 */

import { useTranslations } from "next-intl"
import { useCallback, useEffect, useRef, useState } from "react"

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { restartSidecar } from "@/lib/native/local-runtime"
import { onProxyPolicyChange } from "@/lib/network/proxy-events"
import { applyProxyToRust, getProxyRuntimeStatus } from "@/stores/network-proxy"
import type { ProxyActiveStatus, ProxyOwnerApplication } from "@/types/network/proxy"

/**
 * How often to re-read while the panel is on screen. Processes start and end
 * without telling the renderer, so an event for the policy alone is not enough.
 */
export const STATUS_REFRESH_MS = 5_000

/** Owners the Host never restarts: a new policy reaches the next one started. */
const NEXT_START_OWNERS = [
  { owner: "background-job", label: "owner.backgroundJobs" },
  { owner: "plugin-process", label: "owner.pluginProcesses" },
] as const

type Load = { kind: "loading" } | { kind: "failed" } | { kind: "ready"; status: ProxyActiveStatus }

export function ProxyApplicationStatus() {
  const t = useTranslations("settings.network.application")
  const [load, setLoad] = useState<Load>({ kind: "loading" })
  const [confirming, setConfirming] = useState(false)
  const [restarting, setRestarting] = useState(false)
  const [restartFailed, setRestartFailed] = useState(false)

  const [retrying, setRetrying] = useState(false)
  /** The newest read: one that started earlier says nothing about now. */
  const newestRead = useRef(0)

  const refresh = useCallback(async () => {
    const read = ++newestRead.current
    const next = await getProxyRuntimeStatus().then(
      (status): Load => ({ kind: "ready", status }),
      (): Load => ({ kind: "failed" })
    )
    if (newestRead.current === read) setLoad(next)
  }, [])

  useEffect(() => {
    const refreshWhenSeen = () => {
      if (document.visibilityState !== "hidden") void refresh()
    }
    // The first read is the subscription's initial snapshot, not a derived
    // state write; later reads follow the native policy and the clock.
    void refresh()
    const stop = onProxyPolicyChange(() => void refresh())
    document.addEventListener("visibilitychange", refreshWhenSeen)
    const timer = setInterval(refreshWhenSeen, STATUS_REFRESH_MS)
    return () => {
      stop()
      document.removeEventListener("visibilitychange", refreshWhenSeen)
      clearInterval(timer)
    }
  }, [refresh])

  const applications = (load.kind === "ready" && load.status.applications) || []
  const agentRuntime = applications.find((row) => row.owner === "agent-runtime")
  const pending = agentRuntime?.state === "restart-pending"
  const running = NEXT_START_OWNERS.map(({ owner, label }) => {
    const rows = applications.filter((row) => row.owner === owner)
    const outdated = rows.filter((row) => row.state === "restart-pending").length
    return { owner, label, total: rows.length, outdated }
  }).filter((group) => group.total > 0)

  // Refused settings stay refused until something is pushed again, and a locked
  // keyring gives no setting to change for that.
  const retry = async () => {
    setRetrying(true)
    try {
      await applyProxyToRust()
    } catch {
      // The refreshed status names the reason.
    } finally {
      setRetrying(false)
      void refresh()
    }
  }

  const restart = async () => {
    setRestarting(true)
    setRestartFailed(false)
    try {
      await restartSidecar()
    } catch {
      setRestartFailed(true)
    } finally {
      setRestarting(false)
      setConfirming(false)
      void refresh()
    }
  }

  if (load.kind === "loading") {
    return (
      <p className="text-xs text-muted-foreground" role="status">
        {t("loading")}
      </p>
    )
  }
  if (load.kind === "failed") {
    return (
      <p className="text-xs text-destructive" role="alert">
        {t("unavailable")}
      </p>
    )
  }
  const { status } = load
  if (status.applications === undefined) return null

  return (
    <section
      className="space-y-3 rounded-md border p-3"
      aria-labelledby="proxy-application-title"
      data-testid="proxy-application-status"
    >
      <div className="space-y-1">
        <h3 id="proxy-application-title" className="text-sm font-medium">
          {t("title")}
        </h3>
        <p className="text-xs text-muted-foreground">{t("description")}</p>
      </div>

      <div className="flex flex-wrap items-center gap-2 text-xs" data-testid="proxy-policy-state">
        <Badge variant={status.state === "ready" ? "secondary" : "destructive"}>
          {t(`policy.${status.state}`)}
        </Badge>
        {status.errorCode && (
          <span className="font-mono text-muted-foreground">{status.errorCode}</span>
        )}
        {status.state !== "ready" && (
          <Button size="sm" variant="outline" onClick={() => void retry()} disabled={retrying}>
            {t("retry")}
          </Button>
        )}
      </div>

      <div className="space-y-2" data-testid="proxy-owner-agent-runtime">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-sm">{t("owner.agentRuntime")}</span>
          <OwnerBadge application={agentRuntime} />
        </div>
        {pending && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-muted-foreground">
              {t(status.state === "ready" ? "pendingHint" : "pendingBlockedHint")}
            </p>
            {/* A new process would be refused as well, so there is nothing to restart into. */}
            {status.state === "ready" && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => setConfirming(true)}
                disabled={restarting}
              >
                {t("restart")}
              </Button>
            )}
          </div>
        )}
        {restartFailed && (
          <p className="text-xs text-destructive" role="alert">
            {t("restartFailed")}
          </p>
        )}
      </div>

      {running.length > 0 && (
        <div className="space-y-2">
          {running.map(({ owner, label, total, outdated }) => (
            <div
              key={owner}
              className="flex flex-wrap items-center justify-between gap-2"
              data-testid={`proxy-owner-${owner}`}
            >
              <span className="text-sm">{t(label)}</span>
              <Badge variant={outdated > 0 ? "outline" : "secondary"}>
                {outdated > 0
                  ? t("ownerState.outdatedCount", { outdated, total })
                  : t("ownerState.currentCount", { total })}
              </Badge>
            </div>
          ))}
          {running.some((group) => group.outdated > 0) && (
            <p className="text-xs text-muted-foreground">{t("nextStartHint")}</p>
          )}
        </div>
      )}

      <p className="text-xs text-muted-foreground">{t("notCovered")}</p>

      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("restartTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{t("restartDescription")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={restarting}>{t("restartCancel")}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={restarting}
              onClick={(event) => {
                // Keep the dialog open until the stop is confirmed.
                event.preventDefault()
                void restart()
              }}
            >
              {t("restartConfirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  )
}

function OwnerBadge({ application }: { application?: ProxyOwnerApplication }) {
  const t = useTranslations("settings.network.application")
  if (!application) return <Badge variant="outline">{t("ownerState.notRunning")}</Badge>
  if (application.state === "current") {
    return <Badge variant="secondary">{t("ownerState.current")}</Badge>
  }
  return <Badge variant="destructive">{t("ownerState.pending")}</Badge>
}
