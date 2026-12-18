"use client"

/**
 * Settings → Account → delete the official Cognia account (ADR-0215 §10).
 *
 * States, read from the identity Worker:
 *
 * - nothing pending, on a Worker that declares it checks the confirmed window
 *   (`confirmsCoolingOffDays`) and reports a whole-day window: "Delete
 *   account" opens an inline confirmation that says what goes (the account and
 *   its linked sign-ins, after that window) and what stays (everything on this
 *   device), and offers a backup first. Confirming asks the person to sign in
 *   again; the request is made with that fresh sign-in and the window the
 *   person saw (`confirmAccountDeletion`).
 * - nothing pending on a Worker without that declaration: new requests are
 *   paused, with the reason. Without a known window: the same, with that
 *   reason.
 * - pending: the purge date, and "Cancel deletion".
 * - purging: no actions left.
 * - the read failed: the reason, and a retry.
 *
 * Every request is followed by a fresh read. After a deletion request the
 * window that was actually scheduled is measured from the re-read's UTC
 * timestamps and compared with the confirmed days; a difference is shown, not
 * reported as success. A write whose answer was lost is never sent again on
 * its own: the screen reads first and shows what the Worker holds.
 *
 * The local profile is never touched here: deleting it is the Danger tab.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import Link from "next/link"
import { useTranslations } from "next-intl"
import { ArchiveIcon, Trash2Icon, Undo2Icon } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { captureAccountScope } from "@/lib/accounts/active-account-id"
import { readCloudSessionState } from "@/lib/identity/cloud-session"
import { fetchOfficialAccountConfig } from "@/lib/identity/official-account-config"
import {
  AccountDeletionError,
  canRequestDeletion,
  cancelAccountDeletion,
  checkDeletionWindow,
  confirmAccountDeletion,
  readAccountDeletion,
  type OfficialDeletionState,
} from "@/lib/identity/official-account-deletion"
import { isOfficialIssuer, type OfficialDeployment } from "@/lib/identity/official-deployment"
import { platformSignInDrivers } from "@/lib/logto/platform-drivers"
import { LogtoSignInCancelled } from "@/lib/logto/capacitor-drivers"
import { decodeJwtPayload, stringClaim } from "@/lib/security/jwt-payload"

import type { LogtoSession } from "@/lib/logto/client"

export interface OfficialAccountDeletionDeps {
  read?: typeof readAccountDeletion
  cancel?: typeof cancelAccountDeletion
  confirm?: typeof confirmAccountDeletion
  readConfig?: typeof fetchOfficialAccountConfig
  drivers?: typeof platformSignInDrivers
  /** Resolve a fresh bearer session for this profile before API calls. */
  resolveSession?: () => Promise<LogtoSession | null>
}

export interface OfficialAccountDeletionProps {
  deployment: OfficialDeployment
  /** The profile's active official session. */
  session: LogtoSession
  /** Profile owning this session; enables automatic token refresh and scope fencing. */
  localAccountId?: string
  deps?: OfficialAccountDeletionDeps
}

type Phase = "idle" | "confirming" | "awaiting-sign-in" | "working"

/** The last deletion request from this screen, kept to check what the Worker scheduled. */
interface Submitted {
  /** The whole days the person confirmed and the request carried. */
  days: number
  /** The request's answer was lost, so whether it went through is read back. */
  unanswered: boolean
}

function isCancel(cause: unknown): boolean {
  return (
    cause instanceof LogtoSignInCancelled || (cause instanceof Error && cause.name === "AbortError")
  )
}

function codeOf(cause: unknown): AccountDeletionError["code"] | null {
  return cause instanceof AccountDeletionError ? cause.code : null
}

/** Two decimals at most: a window that is off by an hour still reads as different. */
function roundDays(days: number): number {
  return Math.round(days * 100) / 100
}

export function OfficialAccountDeletion({
  deployment,
  session,
  localAccountId,
  deps = {},
}: OfficialAccountDeletionProps) {
  const t = useTranslations("account.identity.deletion")
  const [state, setState] = useState<OfficialDeletionState | null>(null)
  const loadId = useRef(0)
  const [readError, setReadError] = useState<string | null>(null)
  const [phase, setPhase] = useState<Phase>("idle")
  const [submitted, setSubmitted] = useState<Submitted | null>(null)
  const signInWait = useRef<AbortController | null>(null)
  // One write at a time: a second click before the first settles does nothing.
  const writing = useRef(false)
  const mountedRef = useRef(true)
  const phaseRef = useRef<Phase>("idle")
  const depsRef = useRef(deps)
  useEffect(() => {
    depsRef.current = deps
    phaseRef.current = phase
  })

  const resolveActiveSession = useCallback(async (): Promise<LogtoSession> => {
    if (depsRef.current.resolveSession) {
      const fresh = await depsRef.current.resolveSession()
      if (!fresh) throw new AccountDeletionError("unauthorized", "session expired")
      return fresh
    }
    if (!localAccountId) return session
    const currentState = await readCloudSessionState({ localAccountId })
    if (
      currentState.status === "active" &&
      isOfficialIssuer(currentState.session.issuer, deployment)
    ) {
      return currentState.session
    }
    throw new AccountDeletionError("unauthorized", "session expired")
  }, [deployment, localAccountId, session])

  const explain = useCallback(
    (cause: unknown): string => {
      if (cause instanceof AccountDeletionError) {
        if (cause.code === "different-person") return t("error.differentPerson")
        if (cause.code === "stale-sign-in") return t("error.staleSignIn")
        if (cause.code === "unauthorized") return t("error.unauthorized")
        if (cause.code === "unknown-period") return t("error.unknownPeriod")
        if (cause.code === "period-changed") return t("error.periodChanged")
        if (cause.code === "in-progress") return t("error.inProgress")
        if (cause.code === "offline") return t("error.offline")
      }
      return t("error.generic", { message: cause instanceof Error ? cause.message : String(cause) })
    },
    [t]
  )

  // Read once per session: the translator takes a new identity on renders,
  // and a read that followed it would undo every state change it reports.
  const explainRef = useRef(explain)
  useEffect(() => {
    explainRef.current = explain
  })
  // Only a declaring Worker can take a new request, so only then is the
  // window worth completing from the public config.
  const withPeriod = useCallback(
    async (next: OfficialDeletionState): Promise<OfficialDeletionState> => {
      if (
        next.coolingOffDays !== undefined ||
        next.confirmsCoolingOffDays !== true ||
        (next.status !== "none" && next.status !== "cancelled")
      )
        return next
      const config = await (depsRef.current.readConfig ?? fetchOfficialAccountConfig)(deployment, {
        forceRefresh: true,
      })
      return config?.coolingOffDays === undefined
        ? next
        : { ...next, coolingOffDays: config.coolingOffDays }
    },
    [deployment]
  )

  /** Read the Worker's state. Resolves with it, or `null` when the read failed or was superseded. */
  const load = useCallback(async (): Promise<OfficialDeletionState | null> => {
    const id = ++loadId.current
    setReadError(null)
    setState(null)
    try {
      const activeSession = await resolveActiveSession()
      const next = await (depsRef.current.read ?? readAccountDeletion)(activeSession)
      if (!mountedRef.current || id !== loadId.current) return null
      const resolved = await withPeriod(next)
      if (!mountedRef.current || id !== loadId.current) return null
      setState(resolved)
      return resolved
    } catch (cause) {
      if (!mountedRef.current || id !== loadId.current) return null
      setState(null)
      setReadError(explainRef.current(cause))
      return null
    }
  }, [withPeriod, resolveActiveSession])

  useEffect(() => {
    mountedRef.current = true
    queueMicrotask(() => void load())
    const refreshOnFocus = () => {
      if (document.visibilityState === "hidden") return
      if (phaseRef.current === "awaiting-sign-in" || phaseRef.current === "working") return
      void load()
    }
    window.addEventListener("focus", refreshOnFocus)
    document.addEventListener("visibilitychange", refreshOnFocus)
    return () => {
      mountedRef.current = false
      window.removeEventListener("focus", refreshOnFocus)
      document.removeEventListener("visibilitychange", refreshOnFocus)
      signInWait.current?.abort()
    }
  }, [load])

  const stopSignInWait = () => {
    const active = signInWait.current
    signInWait.current = null
    active?.abort()
    setPhase("confirming")
  }

  /** Re-read after a deletion request and say what was really scheduled. */
  const recheck = async (request: Submitted) => {
    setSubmitted(request)
    const reread = await load()
    if (!reread || !mountedRef.current) return
    if (reread.status === "pending") {
      if (checkDeletionWindow(reread, request.days).kind === "matches") {
        toast.success(t("requested"))
      }
      // A different or unmeasurable window is shown beside the pending state.
    } else if (reread.status === "purging") {
      toast.error(t("error.inProgress"))
    }
    // Nothing scheduled is shown beside the start button.
  }

  const confirm = async (days: number) => {
    if (writing.current) return
    writing.current = true
    const controller = new AbortController()
    signInWait.current = controller
    const assertProfileScope = localAccountId ? captureAccountScope(localAccountId) : null
    const { drivers, redirectUri, clientKind } = (depsRef.current.drivers ?? platformSignInDrivers)(
      { issuerKind: deployment.issuerKind, signal: controller.signal }
    )
    setPhase("awaiting-sign-in")
    setSubmitted(null)
    try {
      let answered = true
      try {
        const activeSession = await resolveActiveSession()
        await (depsRef.current.confirm ?? confirmAccountDeletion)(
          deployment,
          drivers,
          { redirectUri, clientKind },
          activeSession,
          {
            signal: controller.signal,
            expectedCoolingOffDays: days,
            assertActive: async (expectedSub) => {
              assertProfileScope?.()
              if (!mountedRef.current) {
                const aborted = new Error("Account deletion confirmation unmounted")
                aborted.name = "AbortError"
                throw aborted
              }
              const latest = await resolveActiveSession()
              if (stringClaim(decodeJwtPayload(latest.accessToken), "sub") !== expectedSub) {
                throw new AccountDeletionError(
                  "unauthorized",
                  "the profile session changed while confirming deletion"
                )
              }
            },
            onSubmitting: () => {
              if (mountedRef.current) setPhase("working")
            },
          }
        )
      } catch (cause) {
        if (codeOf(cause) !== "unknown-outcome") throw cause
        answered = false
      }
      if (!mountedRef.current) return
      // Whatever the POST said, the re-read decides what the person is told.
      setPhase("working")
      await recheck({ days, unanswered: !answered })
      if (mountedRef.current) setPhase("idle")
    } catch (cause) {
      drivers.abandon?.()
      if (!mountedRef.current) return
      const code = codeOf(cause)
      if (code === "in-progress") {
        // Another request is already being purged: show that state.
        setPhase("idle")
        toast.error(explain(cause))
        void load()
        return
      }
      setPhase("confirming")
      if (isCancel(cause)) return
      toast.error(explain(cause))
      // The window changed: show the new one and ask for a new confirmation.
      if (code === "period-changed") void load()
    } finally {
      writing.current = false
      if (signInWait.current === controller) {
        signInWait.current = null
      }
    }
  }

  const reportCancel = (status: OfficialDeletionState["status"], unanswered: boolean) => {
    if (status === "cancelled") toast.success(t("cancelled"))
    else if (status === "none") toast.error(t("error.nothingToCancel"))
    else if (status === "purging") toast.error(t("error.inProgress"))
    else toast.error(unanswered ? t("error.cancelUnconfirmed") : t("error.stillPending"))
  }

  const cancelDeletion = async () => {
    if (writing.current) return
    writing.current = true
    setPhase("working")
    try {
      const activeSession = await resolveActiveSession()
      let next: OfficialDeletionState
      try {
        next = await (depsRef.current.cancel ?? cancelAccountDeletion)(activeSession)
      } catch (cause) {
        if (codeOf(cause) !== "unknown-outcome") throw cause
        // The answer was lost: read what the Worker holds; never resend.
        if (!mountedRef.current) return
        setSubmitted(null)
        const reread = await load()
        if (reread && mountedRef.current) reportCancel(reread.status, true)
        return
      }
      if (!mountedRef.current) return
      const resolved = await withPeriod(next)
      if (!mountedRef.current) return
      setSubmitted(null)
      setState(resolved)
      reportCancel(next.status, false)
    } catch (cause) {
      if (!mountedRef.current) return
      toast.error(explain(cause))
      if (codeOf(cause) === "in-progress") void load()
    } finally {
      writing.current = false
      if (mountedRef.current) setPhase("idle")
    }
  }

  const windowCheck =
    state?.status === "pending" && submitted
      ? { ...checkDeletionWindow(state, submitted.days), confirmed: submitted.days }
      : null

  return (
    <section
      className="flex flex-col gap-2 border-t pt-4"
      data-testid="official-account-deletion"
      data-status={state?.status ?? (readError ? "error" : "loading")}
    >
      <h4 className="text-xs font-medium text-muted-foreground">{t("title")}</h4>

      {readError ? (
        <div className="flex flex-col gap-2">
          <p role="alert" className="text-xs text-destructive">
            {readError}
          </p>
          {submitted ? (
            <p
              className="text-xs text-muted-foreground"
              data-testid="official-account-deletion-recheck"
            >
              {t("recheckPending")}
            </p>
          ) : null}
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="self-start"
            onClick={() => void load()}
            data-testid="official-account-deletion-retry"
          >
            {t("retry")}
          </Button>
        </div>
      ) : state === null ? (
        <p className="flex items-center gap-2 text-xs text-muted-foreground" role="status">
          <Spinner className="size-3" />
          {t("loading")}
        </p>
      ) : state.status === "purging" ? (
        <p
          className="text-sm text-muted-foreground"
          data-testid="official-account-deletion-purging"
        >
          {t("purging")}
        </p>
      ) : state.status === "pending" ? (
        <div className="flex flex-col gap-2">
          <p className="text-sm" data-testid="official-account-deletion-pending">
            {state.purgeAfter
              ? t("pending", { date: new Date(state.purgeAfter).toLocaleString() })
              : t("pendingNoDate")}
          </p>
          {windowCheck?.kind === "differs" ? (
            <p
              role="alert"
              className="text-xs text-destructive"
              data-testid="official-account-deletion-window-differs"
            >
              {t("windowDiffers", {
                date: state.purgeAfter ? new Date(state.purgeAfter).toLocaleString() : "",
                actual: roundDays(windowCheck.actualDays),
                confirmed: windowCheck.confirmed,
              })}
            </p>
          ) : windowCheck?.kind === "unverifiable" ? (
            <p
              role="alert"
              className="text-xs text-destructive"
              data-testid="official-account-deletion-window-unverified"
            >
              {t("windowUnverified", { confirmed: windowCheck.confirmed })}
            </p>
          ) : null}
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="self-start"
            disabled={phase === "working"}
            onClick={() => void cancelDeletion()}
            data-testid="official-account-deletion-cancel"
          >
            <Undo2Icon data-icon="inline-start" />
            {t("cancel")}
          </Button>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {submitted ? (
            <p
              role="alert"
              className="text-xs text-destructive"
              data-testid="official-account-deletion-not-scheduled"
            >
              {submitted.unanswered ? t("error.notScheduledUnanswered") : t("error.notScheduled")}
            </p>
          ) : null}
          {state.confirmsCoolingOffDays !== true ? (
            <p
              className="text-xs text-muted-foreground"
              data-testid="official-account-deletion-paused"
            >
              {t("paused")}
            </p>
          ) : !canRequestDeletion(state) ? (
            <div className="flex flex-col gap-2">
              <p role="alert" className="text-xs text-destructive">
                {t("error.unknownPeriod")}
              </p>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="self-start"
                onClick={() => void load()}
                data-testid="official-account-deletion-retry"
              >
                {t("retry")}
              </Button>
            </div>
          ) : phase === "idle" ? (
            <div className="flex flex-col gap-2">
              <p className="text-xs text-muted-foreground">
                {t("description", { days: state.coolingOffDays })}
              </p>
              <Button
                type="button"
                size="sm"
                variant="destructive"
                className="self-start"
                onClick={() => {
                  setSubmitted(null)
                  setPhase("confirming")
                  void load()
                }}
                data-testid="official-account-deletion-start"
              >
                <Trash2Icon data-icon="inline-start" />
                {t("delete")}
              </Button>
            </div>
          ) : (
            <div className="flex flex-col gap-2" data-testid="official-account-deletion-confirm">
              <p className="text-sm">{t("confirmBody", { days: state.coolingOffDays })}</p>
              <p className="text-xs text-muted-foreground">{t("confirmLocal")}</p>
              <Button asChild size="sm" variant="outline" className="self-start">
                <Link href="/me/backup" data-testid="official-account-deletion-backup">
                  <ArchiveIcon data-icon="inline-start" />
                  {t("backupFirst")}
                </Link>
              </Button>
              {phase === "awaiting-sign-in" ? (
                <div
                  className="flex items-center gap-2 text-xs text-muted-foreground"
                  role="status"
                >
                  <Spinner className="size-3" />
                  {t("awaitingSignIn")}
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={stopSignInWait}
                    data-testid="official-account-deletion-stop"
                  >
                    {t("stop")}
                  </Button>
                </div>
              ) : phase === "working" ? (
                <div
                  className="flex items-center gap-2 text-xs text-muted-foreground"
                  role="status"
                  data-testid="official-account-deletion-submitting"
                >
                  <Spinner className="size-3" />
                  {t("submitting")}
                </div>
              ) : (
                <div className="flex gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="destructive"
                    onClick={() => void confirm(state.coolingOffDays)}
                    data-testid="official-account-deletion-confirm-button"
                  >
                    {t("confirm")}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => setPhase("idle")}
                    data-testid="official-account-deletion-back"
                  >
                    {t("back")}
                  </Button>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  )
}

export default OfficialAccountDeletion
