"use client"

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
import { isOfficialIssuer, type OfficialDeployment } from "@/lib/identity/official-deployment"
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
  const [confirm, setConfirm] = useState<{ action: Action; label: string } | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const active = useRef<AbortController | null>(null)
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
      const passkey = action && ("passkeyId" in action || "enroll" in action)
      setConfirm(null)
      setBusy(true)
      setNotice(null)
      setError(null)
      // Reserve the popup while the click still carries browser user activation.
      let login: ReturnType<typeof platformSignInDrivers> | undefined
      try {
        if (passkey) login = platformSignInDrivers({ issuerKind: deployment.issuerKind, signal })
        const assertProfile = captureAccountScope(localAccountId)
        const current = await resolve()
        signal.throwIfAborted()
        assertProfile()
        let next: AccountAccessSnapshot
        if (!action) next = await readAccountAccess(current, { signal })
        else if ("sessionId" in action || "others" in action)
          next = await endAccountSessions(current, action, { signal })
        else {
          next = await changeRecoveryPasskey(deployment, current, login!, action, {
            signal,
            assertActive: async () => {
              await resolve()
              assertProfile()
            },
          })
        }
        signal.throwIfAborted()
        assertProfile()
        setData(next)
        if (action) {
          if ("enroll" in action && next.passkeys.length === 0)
            throw new AccountAccessError("failed")
          if (passkey) onMethodsChanged()
          setNotice("enroll" in action ? "enrolled" : "passkeyId" in action ? "removed" : "ended")
        }
      } catch (cause) {
        login?.drivers.abandon?.()
        if (!signal.aborted) {
          const code = cause instanceof AccountAccessError ? cause.code : "failed"
          if (code === "expired" || code === "stale") setData(null)
          setError(code)
        }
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
  return (
    <section className="space-y-3 rounded-lg border p-3 text-xs" aria-busy={busy}>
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
      {error ? (
        <p role="alert" className="text-destructive">
          {t(`error.${error}`)}
        </p>
      ) : null}
      {busy ? <p role="status">{t("waiting")}</p> : null}
      {notice ? <p role="status">{t(notice)}</p> : null}
      {data ? (
        <div className="space-y-3">
          <p className="text-muted-foreground">{t("hint")}</p>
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
          <h4 className="text-sm font-medium">{t("recovery")}</h4>
          <p className="text-muted-foreground">{t("explain")}</p>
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
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={blocked}
            onClick={() => void run({ enroll: true })}
          >
            {t("enroll")}
          </Button>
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
