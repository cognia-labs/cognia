"use client"

/**
 * "Disconnect {Host}" control at the bottom of the mobile profile screen. It
 * removes this device's pairing with one desktop Host through
 * `useCompanionSignOut`; it does not sign out of Cognia Cloud (that lives on
 * the cloud-account page) and does not touch the model subscription.
 *
 * The confirm dialog names the Host, the saved Host that takes over when it is
 * the active one, what is cleared on this device and what is kept. Until the
 * removal is submitted, Cancel withdraws it with nothing changed. Once it is
 * submitted, Cancel and Escape are disabled and the dialog closes only on the
 * final result. A failure that leaves the Host paired keeps the dialog on that
 * Host, so a retry names it explicitly instead of whichever Host took over.
 */

import { useCallback, useEffect, useId, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { UnplugIcon } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog"
import { Label } from "@/components/ui/label"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import {
  useCompanionSignOut,
  type CompanionHostSummary,
  type DisconnectPlan,
  type SignOutFailure,
  type SignOutOutcome,
} from "@/hooks/companion/use-companion-sign-out"
import { cn } from "@/lib/utils"

export interface SignOutButtonProps {
  className?: string
}

export function SignOutButton({ className }: SignOutButtonProps) {
  const t = useTranslations("mobile.me.signOut")
  const hintId = useId()
  const takeoverId = useId()
  const prompt = useCallback(
    (host: CompanionHostSummary) => ({
      reason: t("biometricReason", { host: host.label }),
      title: t("biometricTitle", { host: host.label }),
      description: t("biometricDescription", { host: host.label }),
    }),
    [t]
  )
  const { plan, loading, loadError, reload, signOut, cancel, resetTarget, pending, phase } =
    useCompanionSignOut({ prompt })
  const [open, setOpen] = useState(false)
  // The plan the person confirmed, shown unchanged while it runs: the routed
  // Host moves to the successor mid-removal and `plan` follows it.
  const [submitted, setSubmitted] = useState<DisconnectPlan | null>(null)
  const [failure, setFailure] = useState<SignOutFailure | null>(null)
  const [fallbackChoice, setFallbackChoice] = useState("")
  const attemptRef = useRef(0)
  const mountedRef = useRef(false)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const shown = submitted ?? plan
  const locked = phase === "removing"
  const takeover = shown?.active
    ? (shown.alternatives.find((host) => host.hostId === fallbackChoice) ??
      shown.alternatives[0] ??
      null)
    : null
  // After a failure the retry may only name the Host that failed. If that Host
  // is gone meanwhile there is nothing left to retry.
  const retryUnavailable = failure !== null && shown?.host.hostId !== failure.host.hostId

  const dismiss = useCallback(() => {
    attemptRef.current += 1
    setOpen(false)
    setSubmitted(null)
    setFailure(null)
    setFallbackChoice("")
    resetTarget()
  }, [resetTarget])

  const onOpenChange = useCallback(
    (next: boolean) => {
      if (next) {
        setOpen(true)
        return
      }
      // Before submission this withdraws the attempt with nothing changed.
      // After it the removal is with the Host; only its result closes this.
      if (!cancel()) return
      dismiss()
    },
    [cancel, dismiss]
  )

  const describeFailure = useCallback(
    (outcome: SignOutFailure): string => {
      const host = outcome.host.label
      const reason = outcome.message
      if (outcome.state === "switched") {
        return outcome.activeHost
          ? t("failedSwitched", { host, active: outcome.activeHost.label, reason })
          : t("failedSwitchedNoHost", { host, reason })
      }
      if (outcome.state === "removed") return t("failedRemoved", { host, reason })
      if (outcome.state === "unknown") return t("failedUnknown", { host, reason })
      return t("failedUnchanged", { host, reason })
    },
    [t]
  )

  const describeBlocked = useCallback(
    (outcome: Extract<SignOutOutcome, { kind: "blocked" }>, host: string): string | null => {
      switch (outcome.reason) {
        case "cancelled":
        case "in_flight":
          return null
        case "lockout":
          return t("lockoutToast")
        case "scope_changed":
          return t("scopeChangedToast")
        case "account_missing":
          return t("accountMissingToast")
        case "no_host":
          return t("noHostToast")
        case "fallback_invalid":
          return t("fallbackInvalidToast")
        case "error":
          return t("errorToast", { host, reason: outcome.message ?? "" })
      }
    },
    [t]
  )

  const onConfirm = useCallback(async () => {
    if (!shown || retryUnavailable || pending) return
    // Only dismissing the dialog starts a new attempt; a repeated press before
    // `pending` renders shares this one and is answered `in_flight` below.
    const attempt = attemptRef.current
    const target = shown
    setSubmitted(target)
    setFailure(null)
    let outcome: SignOutOutcome
    try {
      outcome = await signOut({
        hostId: target.host.hostId,
        revision: target.revision,
        ...(takeover ? { fallbackHostId: takeover.hostId } : {}),
      })
    } catch (cause) {
      outcome = {
        kind: "blocked",
        reason: "error",
        message: cause instanceof Error ? cause.message : String(cause),
      }
    }
    // Withdrawn before submission: its late "cancelled" must not touch a
    // dialog the person has since closed or reopened.
    if (attempt !== attemptRef.current) return
    // The first press owns the dialog until its own result arrives.
    if (outcome.kind === "blocked" && outcome.reason === "in_flight") return
    const live = mountedRef.current
    if (outcome.kind === "failed" && outcome.retry) {
      if (live) {
        setSubmitted(null)
        setFailure(outcome)
      } else {
        toast.error(describeFailure(outcome))
      }
      return
    }
    if (live) dismiss()
    if (outcome.kind === "ok") {
      toast.success(
        outcome.activeHost
          ? t("successSwitchedToast", {
              host: outcome.host.label,
              active: outcome.activeHost.label,
            })
          : t("successToast", { host: outcome.host.label })
      )
      return
    }
    const message =
      outcome.kind === "failed"
        ? describeFailure(outcome)
        : describeBlocked(outcome, target.host.label)
    if (message) toast.error(message)
  }, [
    describeBlocked,
    describeFailure,
    dismiss,
    pending,
    retryUnavailable,
    shown,
    signOut,
    t,
    takeover,
  ])

  const host = shown?.host.label ?? ""
  const actionLabel =
    phase === "removing"
      ? t("removing", { host })
      : phase === "verifying"
        ? t("verifying")
        : failure
          ? t("retryAction", { host })
          : t("confirmAction")

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      {plan ? (
        <AlertDialogTrigger asChild>
          <Button
            type="button"
            variant="destructive"
            size="lg"
            className={cn("w-full justify-center gap-2", className)}
            data-testid="me-sign-out"
            disabled={pending}
          >
            <UnplugIcon className="size-4" aria-hidden="true" />
            <span className="truncate">{t("cta", { host: plan.host.label })}</span>
          </Button>
        </AlertDialogTrigger>
      ) : (
        <div className={cn("flex flex-col gap-1.5", className)} data-testid="me-sign-out-unavailable">
          <Button
            type="button"
            variant="outline"
            size="lg"
            className="w-full justify-center gap-2"
            data-testid="me-sign-out"
            disabled
            aria-describedby={loading ? undefined : hintId}
          >
            <UnplugIcon className="size-4" aria-hidden="true" />
            {loading ? t("checking") : t("noHostCta")}
          </Button>
          {loading ? null : loadError ? (
            <div className="flex items-center justify-center gap-2">
              <p id={hintId} className="text-xs text-muted-foreground" role="alert">
                {t("loadErrorHint", { reason: loadError })}
              </p>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => void reload()}
                data-testid="me-sign-out-reload"
              >
                {t("loadRetry")}
              </Button>
            </div>
          ) : (
            <p id={hintId} className="text-center text-xs text-muted-foreground">
              {t("noHostHint")}
            </p>
          )}
        </div>
      )}
      <AlertDialogContent
        data-testid="me-sign-out-dialog"
        onEscapeKeyDown={(event) => {
          if (locked) event.preventDefault()
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>
            {shown ? t("confirmTitle", { host }) : t("noHostCta")}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {shown ? t("confirmDescription", { host }) : t("noHostHint")}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {failure ? (
          <p
            role="alert"
            className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive"
            data-testid="me-sign-out-failure"
          >
            {describeFailure(failure)}
          </p>
        ) : null}
        {shown ? (
          <div className="grid gap-3 text-sm">
            {shown.active && shown.alternatives.length > 0 && takeover ? (
              <div className="grid gap-2">
                <p className="font-medium" id={takeoverId}>
                  {t("fallbackField")}
                </p>
                <RadioGroup
                  value={takeover.hostId}
                  onValueChange={setFallbackChoice}
                  disabled={phase !== "idle"}
                  aria-labelledby={takeoverId}
                  className="gap-2"
                  data-testid="me-sign-out-takeover"
                >
                  {shown.alternatives.map((alternative) => (
                    <Label
                      key={alternative.hostId}
                      htmlFor={`${takeoverId}-${alternative.hostId}`}
                      className="font-normal"
                    >
                      <RadioGroupItem
                        value={alternative.hostId}
                        id={`${takeoverId}-${alternative.hostId}`}
                        data-testid={`me-sign-out-takeover-${alternative.hostId}`}
                      />
                      <span className="truncate">{alternative.label}</span>
                    </Label>
                  ))}
                </RadioGroup>
              </div>
            ) : shown.active ? (
              <p data-testid="me-sign-out-sole">{t("takeoverSole", { host })}</p>
            ) : shown.activeHost ? (
              <p data-testid="me-sign-out-stays">
                {t("stayOn", { active: shown.activeHost.label })}
              </p>
            ) : null}
            <div className="grid gap-1">
              <p className="font-medium">{t("clearedTitle")}</p>
              <p className="text-muted-foreground">{t("clearedBody", { host })}</p>
            </div>
            <div className="grid gap-1">
              <p className="font-medium">{t("keptTitle")}</p>
              <p className="text-muted-foreground">
                {shown.alternatives.length > 0 ? t("keptBody") : t("keptBodySole")}
              </p>
            </div>
          </div>
        ) : null}
        {locked ? (
          <p
            role="status"
            className="text-xs text-muted-foreground"
            data-testid="me-sign-out-progress"
          >
            {t("removingNote", { host })}
          </p>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={locked} data-testid="me-sign-out-cancel">
            {failure ? t("close") : t("cancel")}
          </AlertDialogCancel>
          {shown ? (
            <AlertDialogAction
              variant="destructive"
              disabled={pending || retryUnavailable}
              onClick={(event) => {
                event.preventDefault()
                void onConfirm()
              }}
              data-testid="me-sign-out-confirm"
            >
              {actionLabel}
            </AlertDialogAction>
          ) : null}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
