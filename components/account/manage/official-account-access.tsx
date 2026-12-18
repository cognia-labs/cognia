"use client"

/**
 * Settings → Account → cloud logins and recovery passkeys on the official
 * issuer (`/api/account/access`).
 *
 * What the screen shows follows the last read:
 *
 * - an issuer without login management (404): "not supported yet", no
 *   controls;
 * - a refused session (401/403): sign in again;
 * - no answer (offline or timed out), or another failure: the reason and a
 *   retry. Reads are only ever repeated by hand;
 * - the snapshot: logins (or that there are none), recovery passkeys, and
 *   recent activity.
 *
 * Ending one login or all other logins sends exactly that target, once, then
 * reads the list again; a target that is already gone (404) or a request
 * whose answer was lost is followed by the same read, never by a resend.
 *
 * Recovery passkeys are described and managed only when the issuer's live
 * config advertises `passkeyRecovery: true`; otherwise the screen says,
 * without promising anything, that they are not offered or could not be
 * checked.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { useFormatter, useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import { captureAccountScope } from "@/lib/accounts/active-account-id"
import { readCloudSessionState } from "@/lib/identity/cloud-session"
import {
  AccountAccessError,
  changeRecoveryPasskey,
  endAccountSessions,
  readAccountAccess,
  type AccountAccessSnapshot,
  type PasskeyAction,
  type SessionTarget,
} from "@/lib/identity/official-account-access"
import {
  fetchOfficialAccountConfig,
  passkeyRecoveryAvailability,
  type PasskeyRecoveryAvailability,
} from "@/lib/identity/official-account-config"
import { isOfficialIssuer, type OfficialDeployment } from "@/lib/identity/official-deployment"
import { OfficialIdentityLinkError } from "@/lib/identity/official-linked-identities"
import { LogtoSignInCancelled } from "@/lib/logto/capacitor-drivers"
import type { LogtoSession } from "@/lib/logto/client"
import { platformSignInDrivers } from "@/lib/logto/platform-drivers"
import { decodeJwtPayload, stringClaim } from "@/lib/security/jwt-payload"

type Action = PasskeyAction | SessionTarget
interface Props {
  localAccountId: string
  deployment: OfficialDeployment
  session: LogtoSession
  onMethodsChanged: () => void
}

/** Why there is no list to show. */
type ReadFailure = "unsupported" | "expired" | "offline" | "failed"
/** What the last write turned out to do, after the list was read again. */
type Notice = "ended" | "alreadyEnded" | "removed" | "alreadyRemoved" | "enrolled" | "unconfirmed"
/** Why the last write did not happen. */
type ActionError = "lastMethod" | "differentPerson" | "staleSignIn" | "failed"

const READ_FAILURES: ReadonlySet<string> = new Set<ReadFailure>([
  "unsupported",
  "expired",
  "offline",
  "failed",
])

function isCancel(cause: unknown): boolean {
  return (
    cause instanceof LogtoSignInCancelled || (cause instanceof Error && cause.name === "AbortError")
  )
}

function isPasskeyAction(action: Action): action is PasskeyAction {
  return "passkeyId" in action || "enroll" in action
}

export function OfficialAccountAccess({
  localAccountId,
  deployment,
  session,
  onMethodsChanged,
}: Props) {
  const t = useTranslations("account.identity.access")
  const formatter = useFormatter()
  const when = (date: string) =>
    formatter.dateTime(new Date(date), { dateStyle: "medium", timeStyle: "short" })
  const [data, setData] = useState<AccountAccessSnapshot | null>(null)
  const [readFailure, setReadFailure] = useState<ReadFailure | null>(null)
  const [recovery, setRecovery] = useState<PasskeyRecoveryAvailability>("unknown")
  const [confirm, setConfirm] = useState<{ action: Action; label: string } | null>(null)
  const [notice, setNotice] = useState<Notice | null>(null)
  const [actionError, setActionError] = useState<ActionError | null>(null)
  const [busy, setBusy] = useState(false)
  const active = useRef<AbortController | null>(null)
  const dataRef = useRef<AccountAccessSnapshot | null>(null)
  useEffect(() => {
    dataRef.current = data
  })
  const subject = stringClaim(decodeJwtPayload(session.accessToken), "sub")
  const resolve = useCallback(async () => {
    const current = await readCloudSessionState({ localAccountId })
    if (
      !subject ||
      current.status !== "active" ||
      !isOfficialIssuer(current.session.issuer, deployment) ||
      stringClaim(decodeJwtPayload(current.session.accessToken), "sub") !== subject
    ) {
      throw new AccountAccessError("expired")
    }
    return current.session
  }, [deployment, localAccountId, subject])

  const run = useCallback(
    async (action?: Action) => {
      if (active.current) return
      const controller = new AbortController()
      active.current = controller
      const { signal } = controller
      const passkey = action ? isPasskeyAction(action) : false
      setConfirm(null)
      setBusy(true)
      setNotice(null)
      setActionError(null)
      // Reserve the popup while the click still carries browser user activation.
      let login: ReturnType<typeof platformSignInDrivers> | undefined
      try {
        if (passkey) login = platformSignInDrivers({ issuerKind: deployment.issuerKind, signal })
        const assertProfile = captureAccountScope(localAccountId)
        const current = await resolve()
        signal.throwIfAborted()
        assertProfile()

        const showRead = (next: AccountAccessSnapshot) => {
          signal.throwIfAborted()
          assertProfile()
          setData(next)
          setReadFailure(null)
        }
        /** Read the list; a failure replaces it with the reason. */
        const reread = async (withConfig: boolean): Promise<AccountAccessSnapshot | null> => {
          try {
            const [next, config] = await Promise.all([
              readAccountAccess(current, { signal }),
              withConfig
                ? fetchOfficialAccountConfig(deployment, { forceRefresh: true, signal })
                : Promise.resolve(undefined),
            ])
            showRead(next)
            if (config !== undefined) setRecovery(passkeyRecoveryAvailability(config))
            return next
          } catch (cause) {
            if (signal.aborted || !(cause instanceof AccountAccessError)) throw cause
            if (!READ_FAILURES.has(cause.code)) throw cause
            setData(null)
            setReadFailure(cause.code as ReadFailure)
            return null
          }
        }

        if (!action) {
          await reread(true)
          return
        }

        const before = new Set((dataRef.current?.passkeys ?? []).map((row) => row.id))
        let outcome: Notice
        let enrolled: AccountAccessSnapshot | null = null
        try {
          if (!isPasskeyAction(action)) {
            await endAccountSessions(current, action, { signal })
            outcome = "ended"
          } else {
            const next = await changeRecoveryPasskey(deployment, current, login!, action, {
              signal,
              assertActive: async () => {
                await resolve()
                assertProfile()
              },
            })
            if ("enroll" in action) enrolled = next
            outcome = "enroll" in action ? "enrolled" : "removed"
          }
        } catch (cause) {
          if (signal.aborted || isCancel(cause)) throw cause
          if (cause instanceof OfficialIdentityLinkError) {
            if (cause.code === "unauthorized") throw new AccountAccessError("expired")
            setActionError(
              cause.code === "different-person"
                ? "differentPerson"
                : cause.code === "stale-sign-in"
                  ? "staleSignIn"
                  : "failed"
            )
            return
          }
          if (!(cause instanceof AccountAccessError)) throw cause
          if (cause.code === "stale")
            outcome = isPasskeyAction(action) ? "alreadyRemoved" : "alreadyEnded"
          else if (cause.code === "unconfirmed") outcome = "unconfirmed"
          else if (cause.code === "lastMethod" && "passkeyId" in action) {
            // The Worker refuses both a last method and a passkey that is gone.
            const after = await reread(false)
            if (after && !after.passkeys.some((row) => row.id === action.passkeyId)) {
              setNotice("alreadyRemoved")
              onMethodsChanged()
            } else if (after) setActionError("lastMethod")
            return
          } else if (cause.code === "expired") throw cause
          else {
            setActionError("failed")
            return
          }
        }

        // Enrollment already ends with a fresh read; every other write is
        // followed by one, whatever it reported.
        let after: AccountAccessSnapshot | null
        if (enrolled) {
          showRead(enrolled)
          after = enrolled
        } else {
          after = await reread(false)
        }
        if (outcome === "enrolled" && after && !after.passkeys.some((row) => !before.has(row.id))) {
          setActionError("failed")
          return
        }
        setNotice(outcome)
        if (passkey) onMethodsChanged()
      } catch (cause) {
        login?.drivers.abandon?.()
        if (signal.aborted || isCancel(cause)) return
        const code = cause instanceof AccountAccessError ? cause.code : "failed"
        if (code === "expired") {
          setData(null)
          setReadFailure("expired")
        } else setActionError("failed")
      } finally {
        if (active.current === controller) {
          active.current = null
          setBusy(false)
        }
      }
    },
    [deployment, localAccountId, onMethodsChanged, resolve]
  )
  useEffect(() => {
    let disposed = false
    queueMicrotask(() => {
      if (!disposed) void run()
    })
    return () => {
      disposed = true
      active.current?.abort()
      active.current = null
    }
  }, [run])

  const blocked = busy || !!confirm
  if (readFailure === "unsupported") {
    return (
      <section className="space-y-3 rounded-lg border p-3 text-xs" data-testid="official-access">
        <h4 className="text-sm font-medium">{t("title")}</h4>
        <p className="text-muted-foreground" data-testid="official-access-unsupported">
          {t("error.unsupported")}
        </p>
      </section>
    )
  }
  return (
    <section
      className="space-y-3 rounded-lg border p-3 text-xs"
      aria-busy={busy}
      data-testid="official-access"
    >
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-sm font-medium">{t("title")}</h4>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={blocked}
          onClick={() => void run()}
        >
          {t("refresh")}
        </Button>
      </div>
      {readFailure ? (
        <div className="space-y-2">
          <p role="alert" className="text-destructive" data-testid="official-access-read-failure">
            {t(`error.${readFailure}`)}
          </p>
          {readFailure === "offline" || readFailure === "failed" ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={blocked}
              onClick={() => void run()}
              data-testid="official-access-retry"
            >
              {t("retry")}
            </Button>
          ) : null}
        </div>
      ) : null}
      {actionError ? (
        <p role="alert" className="text-destructive" data-testid="official-access-action-error">
          {t(`error.${actionError}`)}
        </p>
      ) : null}
      {busy ? <p role="status">{t("waiting")}</p> : null}
      {notice ? (
        <p role="status" data-testid="official-access-notice">
          {t(notice)}
        </p>
      ) : null}
      {data ? (
        <div className="space-y-3">
          <p className="text-muted-foreground">{t("hint")}</p>
          {data.sessions.length === 0 ? (
            <p className="text-muted-foreground" data-testid="official-access-no-sessions">
              {t("noSessions")}
            </p>
          ) : (
            <ul className="space-y-2">
              {data.sessions.map((row) => {
                const name = row.userAgent || t("unknown")
                return (
                  <li key={row.id} className="flex items-start justify-between gap-2 border-b pb-2">
                    <div className="min-w-0 space-y-0.5">
                      <p className="break-words font-medium">{name}</p>
                      <p>{t("started", { date: when(row.createdAt) })}</p>
                      <p>{t("active", { date: when(row.lastActiveAt) })}</p>
                      <p>{t("expires", { date: when(row.expiresAt) })}</p>
                    </div>
                    {row.current ? (
                      <span className="shrink-0 text-primary">{t("current")}</span>
                    ) : (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={blocked}
                        onClick={() =>
                          setConfirm({
                            action: { sessionId: row.id },
                            label: t("askEnd", { name, date: when(row.createdAt) }),
                          })
                        }
                      >
                        {t("end")}
                      </Button>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
          {data.sessions.some((row) => !row.current) ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={blocked}
              onClick={() => setConfirm({ action: { others: true }, label: t("askOthers") })}
            >
              {t("others")}
            </Button>
          ) : null}
          {recovery === "available" ? (
            <div className="space-y-2" data-testid="official-access-recovery">
              <h4 className="text-sm font-medium">{t("recovery")}</h4>
              <p className="text-muted-foreground">{t("explain")}</p>
              {data.passkeys.length === 0 ? (
                <p className="text-muted-foreground">{t("noPasskeys")}</p>
              ) : (
                <ul className="space-y-1">
                  {data.passkeys.map((row) => (
                    <li className="flex items-center justify-between gap-2" key={row.id}>
                      <div className="min-w-0 break-words">
                        <p>{row.name || t("passkey")}</p>
                        <p>{when(row.createdAt)}</p>
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={blocked}
                        onClick={() =>
                          setConfirm({
                            action: { passkeyId: row.id },
                            label: t("askRemove", { date: when(row.createdAt) }),
                          })
                        }
                      >
                        {t("remove")}
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={blocked}
                onClick={() => void run({ enroll: true })}
              >
                {t("enroll")}
              </Button>
            </div>
          ) : (
            <p className="text-muted-foreground" data-testid="official-access-recovery-off">
              {recovery === "not-offered" ? t("recoveryNotOffered") : t("recoveryUnknown")}
            </p>
          )}
          {confirm ? (
            <div
              role="group"
              aria-label={confirm.label}
              className="space-y-1 rounded-md bg-muted p-2"
            >
              <p>{confirm.label}</p>
              <div className="flex gap-2">
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  onClick={() => void run(confirm.action)}
                >
                  {t("confirm")}
                </Button>
                <Button type="button" variant="outline" size="sm" onClick={() => setConfirm(null)}>
                  {t("cancel")}
                </Button>
              </div>
            </div>
          ) : null}
          {data.activity.length ? (
            <details>
              <summary className="cursor-pointer font-medium">{t("history")}</summary>
              <ol className="mt-1 space-y-1">
                {data.activity.map((item) => (
                  <li className="flex flex-wrap justify-between gap-1" key={item.id}>
                    <span>{t(`events.${item.kind}`)}</span>
                    <time dateTime={item.at}>{when(item.at)}</time>
                  </li>
                ))}
              </ol>
            </details>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}
