"use client"

import { useLiveQuery } from "dexie-react-hooks"
import { AlertTriangleIcon, CheckIcon, SmartphoneIcon, MonitorIcon } from "lucide-react"
import { useTranslations } from "next-intl"
import { useMemo, useState } from "react"
import { toast } from "sonner"
import type { ChatSession } from "@cognia/agent-config-types"

import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Surface } from "@/components/surface/surface"
import { listPairedDevices } from "@/lib/db/paired-devices"
import { getThreadHandoffTicket } from "@/lib/db/thread-handoff-tickets"
import { getDb } from "@/lib/db/schema"
import { getSession } from "@/lib/db/sessions"
import { formatBytesCompact } from "@/lib/observability/format-utils"
import { isTauri } from "@/lib/platform/detect"
import {
  continueOnHostFailure,
  continueOnHostRefusal,
  continueSessionOnAlwaysOnHost,
  type ContinueOnHostProgress,
} from "@/lib/remote-host/code-supply/snapshot-handoff"
import {
  retryThreadHandoff,
  startThreadHandoff,
  startRemoteThreadHandoff,
  THREAD_HANDOFF_TARGET_UNCONFIRMED,
  ThreadHandoffPreflightBlockedError,
  withdrawThreadHandoff,
} from "@/lib/thread-handoff/orchestrator"
import type { ThreadHandoffBlocker } from "@cognia/agent-config-types/thread-handoff"
import type { PairedDeviceRow } from "@cognia/plugin-contract/types/mobile/paired-device"
import { HandoffEnvironmentQuestion } from "@/components/thread-handoff/handoff-environment-question"
import { HostApprovalNotice } from "@/components/plugins/endpoints/host-approval-notice"
import { supportsHostFeatureOperation } from "@/lib/platform/host-feature-manifest"
import { HostConsentRequiredError } from "@/lib/tauri/admin-lease"
import {
  settleHandoffEnvironment,
  type HandoffEnvironmentAnswer,
  type HandoffEnvironmentPlan,
  type HandoffWorkspace,
} from "@/lib/thread-handoff/environment"
import { SshWorkspaceHostGuidance } from "@/components/terminal/ssh-workspace/ssh-workspace-host-guidance"
import { sshWorkspaceBindingOf } from "@/lib/terminal/ssh-workspace-binding"
import { useRemoteHostStore } from "@/stores/remote-host/remote-host-store"

export type ThreadHandoffTargetUnavailableReason =
  "revoked" | "paused" | "not-mobile" | "standalone-required"

export function threadHandoffTargetUnavailableReason(
  device: PairedDeviceRow
): ThreadHandoffTargetUnavailableReason | null {
  if (device.revokedAt) return "revoked"
  if (device.pausedAt) return "paused"
  if (device.platform !== "ios" && device.platform !== "android") return "not-mobile"
  if (!device.capabilities?.includes("thread-handoff-v1")) return "standalone-required"
  return null
}

export interface ThreadHandoffSourceDialogProps {
  session: ChatSession
  open: boolean
  onOpenChange: (open: boolean) => void
}

export function ThreadHandoffSourceDialog({
  session,
  open,
  onOpenChange,
}: ThreadHandoffSourceDialogProps) {
  const t = useTranslations("threadHandoff.source")
  const tPreflight = useTranslations("threadHandoff.inbound")
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  // ADR-0224: an always-on Host can take the working copy along.
  const [withCode, setWithCode] = useState(true)
  const [codeProgress, setCodeProgress] = useState<ContinueOnHostProgress | null>(null)
  // What the chosen target refused, while this conversation is still writable.
  const [refused, setRefused] = useState<readonly ThreadHandoffBlocker[]>([])
  // The environment this conversation uses is not one the Host has to offer.
  const [question, setQuestion] = useState<Extract<HandoffEnvironmentPlan, { kind: "ask" }> | null>(
    null
  )
  const [answer, setAnswer] = useState<HandoffEnvironmentAnswer | null>(null)
  // The Host's owner has to approve. Continuing again then goes through.
  const [consent, setConsent] = useState<{ code: string | null } | null>(null)
  // The target could not be asked, so taking the conversation back is a choice.
  const [withdrawUnconfirmed, setWithdrawUnconfirmed] = useState(false)
  const hosts = useRemoteHostStore((state) => state.hosts)
  const activeHostId = useRemoteHostStore((state) => state.activeHostId)
  const remoteHosts = hosts.filter((host) => host.id !== activeHostId)
  const snapshot = useLiveQuery(async () => {
    if (!open) return undefined
    const devices = await listPairedDevices()
    const ticket = session.handoffLock
      ? await getThreadHandoffTicket(session.handoffLock.ticketId, "source")
      : undefined
    const dispatch = session.handoffLock
      ? await getDb().hostDispatchQueue.get(session.handoffLock.ticketId)
      : undefined
    return { devices, ticket, dispatch }
  }, [open, session.handoffLock?.ticketId])
  const devices = useMemo(() => snapshot?.devices ?? [], [snapshot?.devices])
  const eligible = useMemo(
    () => devices.filter((device) => threadHandoffTargetUnavailableReason(device) === null),
    [devices]
  )
  const selectedRemote = remoteHosts.find((host) => `host:${host.id}` === selectedId)
  const selected = selectedRemote
    ? undefined
    : (eligible.find((device) => device.deviceId === selectedId) ?? eligible[0])
  const locked = Boolean(session.handoffLock)
  // A lightweight SSH workspace (ADR-0082 D1.2) is reached from this desktop:
  // its SSH profile, keyring and pinned host keys are here, and its work stops
  // when this desktop disconnects. No other device can carry it on, and a run
  // that outlives this desktop needs a Cognia Host on that machine.
  const sshBinding = sshWorkspaceBindingOf(session)
  const codeRefusal = selectedRemote?.alwaysOn
    ? continueOnHostRefusal({ session, host: selectedRemote, isDesktop: isTauri() })
    : null
  const offersCode = Boolean(selectedRemote?.alwaysOn) && codeRefusal !== "not-desktop"
  const bringsCode = offersCode && codeRefusal === null && withCode

  /** What was asked or refused concerns the target and form that were chosen then. */
  const startOver = () => {
    setQuestion(null)
    setAnswer(null)
    setConsent(null)
    setRefused([])
  }
  const choose = (id: string) => {
    if (id !== selectedId) startOver()
    setSelectedId(id)
  }

  const reportFailure = (error: unknown, fallback = t("failed")) => {
    if (error instanceof HostConsentRequiredError) {
      setConsent({ code: error.consentCode })
      return
    }
    if (error instanceof ThreadHandoffPreflightBlockedError) {
      setRefused(error.preflight.blockers)
      toast.error(t("preflightBlocked"))
      return
    }
    toast.error(
      error instanceof Error && error.message === "thread_handoff_ai_sdk_minimal_unsupported"
        ? t("minimalUnsupported")
        : fallback
    )
  }

  const fullSession = async () => {
    const row = await getSession(session.id)
    if (!row) throw new Error("Session no longer exists")
    return row
  }

  const startWithCode = async (
    host: (typeof remoteHosts)[number],
    row: ChatSession,
    workspace: HandoffWorkspace
  ) => {
    try {
      const { checkout } = await continueSessionOnAlwaysOnHost(row, host, {
        environment: workspace.environment,
        onProgress: setCodeProgress,
      })
      toast.success(
        checkout.branch
          ? t("codeCompletedBranch", { host: host.label, branch: checkout.branch })
          : t("codeCompleted", { host: host.label })
      )
      onOpenChange(false)
    } catch (error) {
      reportFailure(error, t(`codeFailure.${continueOnHostFailure(error)}`, { host: host.label }))
    } finally {
      setCodeProgress(null)
    }
  }

  const startOnHost = async (host: (typeof remoteHosts)[number]) => {
    const manifest = host.featureManifest
    if (
      manifest &&
      !supportsHostFeatureOperation(manifest, "project.environments", "project_environment_list")
    ) {
      toast.error(t("hostOutdated", { host: host.label }))
      return
    }
    const row = await fullSession()
    const plan = await settleHandoffEnvironment(row, host.id, {
      travels: bringsCode,
      ...(answer ? { answer } : {}),
    })
    if (plan.kind === "ask") {
      setAnswer(null)
      setQuestion(plan)
      return
    }
    if (bringsCode) return startWithCode(host, row, plan.workspace)
    await startRemoteThreadHandoff(
      row,
      {
        hostRef: host.id,
        kind: manifest && "hostIdentity" in manifest ? manifest.hostIdentity.kind : "desktop",
        label: host.label,
      },
      undefined,
      { workspace: plan.workspace }
    )
    toast.success(t("remoteCompleted"))
    onOpenChange(false)
  }

  const start = async () => {
    if (!selected && !selectedRemote) return
    setRefused([])
    setConsent(null)
    setBusy(true)
    try {
      if (selectedRemote) await startOnHost(selectedRemote)
      else if (selected) {
        await startThreadHandoff(await fullSession(), {
          hostRef: selected.deviceId,
          kind: "mobile",
          label: selected.label,
        })
        toast.success(t("started"))
        onOpenChange(false)
      }
    } catch (error) {
      reportFailure(error)
    } finally {
      setBusy(false)
    }
  }

  const retry = async () => {
    if (!session.handoffLock || !snapshot?.ticket) return
    setConsent(null)
    setBusy(true)
    try {
      await retryThreadHandoff(await fullSession(), snapshot.ticket)
      toast.success(t("retryQueued"))
    } catch (error) {
      reportFailure(error)
    } finally {
      setBusy(false)
    }
  }

  const withdraw = async () => {
    if (!snapshot?.ticket) return
    setBusy(true)
    try {
      await withdrawThreadHandoff(snapshot.ticket.ticketId, { unconfirmed: withdrawUnconfirmed })
      setWithdrawUnconfirmed(false)
      toast.success(t("withdrawn"))
      onOpenChange(false)
    } catch (error) {
      const code = error instanceof Error ? error.message : ""
      if (code === THREAD_HANDOFF_TARGET_UNCONFIRMED) setWithdrawUnconfirmed(true)
      else toast.error(code === "thread_handoff_already_moved" ? t("alreadyMoved") : t("failed"))
    } finally {
      setBusy(false)
    }
  }

  const blockerList = (blockers: readonly ThreadHandoffBlocker[] | undefined) =>
    blockers?.length ? (
      <ul aria-label={tPreflight("blockersLabel")} className="space-y-1 text-sm">
        {blockers.map((blocker, index) => (
          <li
            key={`${blocker.kind}:${index}`}
            className={
              blocker.severity === "blocking" ? "text-destructive" : "text-muted-foreground"
            }
          >
            {tPreflight(`blocker.${blocker.kind}`, { ref: blocker.ref })}
          </li>
        ))}
      </ul>
    ) : null

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{locked ? t("statusTitle") : t("title")}</DialogTitle>
          <DialogDescription>
            {locked
              ? t("statusDescription", { state: snapshot?.ticket?.state ?? "frozen" })
              : t("description")}
          </DialogDescription>
        </DialogHeader>

        {locked ? (
          <div className="space-y-3 text-sm">
            <Surface asChild layer="raised" radius="control">
              <p className="border border-amber-500/40 bg-amber-500/10 p-3">
                {session.handoffLock?.state === "committed"
                  ? t("committedReadonly")
                  : t("frozenReadonly")}
              </p>
            </Surface>
            {blockerList(snapshot?.ticket?.preflight?.blockers)}
            {session.handoffLock?.state === "frozen" &&
            (!snapshot?.dispatch ||
              snapshot.dispatch.status === "deadletter" ||
              snapshot?.dispatch?.status === "failed") ? (
              <p className="flex gap-2 text-destructive">
                <AlertTriangleIcon className="mt-0.5 size-4" aria-hidden />
                {t("stranded")}
              </p>
            ) : null}
            {session.handoffLock?.state === "committed" &&
            snapshot?.dispatch?.status === "succeeded" &&
            snapshot.dispatch.terminalCode ? (
              <p className="text-muted-foreground">{t("completedLate")}</p>
            ) : null}
            {withdrawUnconfirmed ? (
              <p role="alert" className="rounded-md border p-3">
                {t("withdrawUnconfirmed", {
                  device: snapshot?.ticket?.target.label ?? t("otherDevice"),
                })}
              </p>
            ) : null}
          </div>
        ) : sshBinding ? (
          <div className="space-y-2" data-testid="thread-handoff-ssh-workspace">
            <p className="text-sm text-muted-foreground">{t("sshWorkspace")}</p>
            <SshWorkspaceHostGuidance binding={sshBinding} capability="offlineRuns" />
          </div>
        ) : (
          <div className="space-y-2">
            {devices.length === 0 && remoteHosts.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t("noDevices")}</p>
            ) : (
              devices.map((device) => {
                const reason = threadHandoffTargetUnavailableReason(device)
                const selectedDevice = selected?.deviceId === device.deviceId
                return (
                  <button
                    key={device.deviceId}
                    type="button"
                    disabled={reason !== null}
                    onClick={() => choose(device.deviceId)}
                    className="flex w-full items-start gap-3 rounded-md border p-3 text-left disabled:cursor-not-allowed disabled:opacity-55"
                  >
                    <SmartphoneIcon className="mt-0.5 size-4 shrink-0" aria-hidden />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium">{device.label}</span>
                      <span className="block text-xs text-muted-foreground">
                        {reason ? t(`unavailable.${reason}`) : t("available")}
                      </span>
                    </span>
                    {selectedDevice ? <CheckIcon className="size-4" aria-hidden /> : null}
                  </button>
                )
              })
            )}
            {remoteHosts.map((host) => (
              <button
                key={host.id}
                type="button"
                disabled={
                  host.connectionState === "revoked" || host.connectionState === "versionMismatch"
                }
                onClick={() => choose(`host:${host.id}`)}
                className="flex w-full items-start gap-3 rounded-md border p-3 text-left disabled:cursor-not-allowed disabled:opacity-55"
              >
                <MonitorIcon className="mt-0.5 size-4 shrink-0" aria-hidden />
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{host.label}</span>
                  <span className="block text-xs text-muted-foreground">
                    {t(
                      host.connectionState === "revoked" ||
                        host.connectionState === "versionMismatch"
                        ? "remoteUnavailable"
                        : "remoteAvailable"
                    )}
                  </span>
                </span>
                {selectedRemote?.id === host.id ? (
                  <CheckIcon className="size-4" aria-hidden />
                ) : null}
              </button>
            ))}
            {selectedRemote && offersCode ? (
              <label className="flex items-start gap-3 rounded-md border p-3 text-sm">
                <Checkbox
                  checked={bringsCode}
                  disabled={busy || codeRefusal !== null}
                  onCheckedChange={(checked) => {
                    startOver()
                    setWithCode(checked === true)
                  }}
                  aria-label={t("withCode")}
                  className="mt-0.5"
                />
                <span className="min-w-0 flex-1">
                  <span className="block font-medium">{t("withCode")}</span>
                  <span className="block text-xs text-muted-foreground">
                    {codeRefusal === null
                      ? t("withCodeDescription", { host: selectedRemote.label })
                      : t("withCodeUnsupported", { host: selectedRemote.label })}
                  </span>
                </span>
              </label>
            ) : null}
            {question && selectedRemote ? (
              <HandoffEnvironmentQuestion
                question={question}
                host={selectedRemote.label}
                answer={answer}
                onAnswer={setAnswer}
                disabled={busy}
              />
            ) : null}
            {codeProgress && selectedRemote ? (
              <p role="status" className="text-xs text-muted-foreground">
                {t(`codeProgress.${codeProgress.step}`, {
                  host: selectedRemote.label,
                  sent: formatBytesCompact(codeProgress.sentBytes ?? 0),
                  total: formatBytesCompact(codeProgress.totalBytes ?? 0),
                })}
              </p>
            ) : null}
            {blockerList(refused)}
            <p className="text-xs text-muted-foreground">{t("lossDisclosure")}</p>
          </div>
        )}

        {consent ? (
          <HostApprovalNotice
            approval={{
              busy,
              waiting: { ...consent, again: () => void (locked ? retry() : start()) },
            }}
            host={locked ? snapshot?.ticket?.target.label : selectedRemote?.label}
          />
        ) : null}

        <DialogFooter>
          {locked && session.handoffLock?.state === "frozen" && snapshot?.ticket ? (
            <Button
              variant={withdrawUnconfirmed ? "destructive" : "outline"}
              disabled={busy}
              onClick={() => void withdraw()}
            >
              {t(withdrawUnconfirmed ? "withdrawAnyway" : "withdraw")}
            </Button>
          ) : null}
          {locked &&
          (session.handoffLock?.state === "frozen" || snapshot?.ticket?.target.kind !== "mobile") &&
          snapshot?.ticket &&
          snapshot?.dispatch?.status !== "succeeded" ? (
            <Button disabled={busy} onClick={() => void retry()}>
              {t("retry")}
            </Button>
          ) : !locked && !sshBinding ? (
            <Button
              disabled={busy || (!selected && !selectedRemote) || (question !== null && !answer)}
              onClick={() => void start()}
            >
              {busy ? t("starting") : t("continue")}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
