"use client"

/**
 * Danger-zone tab: delete the selected local account. The last account can't be
 * deleted, and deleting the active account hands activation to a replacement
 * (the first other account).
 *
 * `deleteAccount` drops the account's database, so nothing can be undone once
 * it runs. The one safety net is typing the account's exact name beforehand:
 * confirming starts the deletion at once and no undo is offered.
 */

import { toErrorMessage } from "@/lib/utils/common-helpers"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { useEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { Trash2Icon } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Spinner } from "@/components/ui/spinner"
import type { LocalAccountRecord } from "@/lib/accounts/account-types"
import type { ProfileCloudIdentityStep } from "@/lib/identity/forget-profile-identity"
import { useAccountStore } from "@/stores/account/account-store"

/** Machine step names → label keys under `account.manage.cloudIdentityStep`. */
const CLOUD_IDENTITY_STEP_KEY: Record<ProfileCloudIdentityStep, string> = {
  session: "session",
  binding: "binding",
  "collab-connection": "collabConnection",
  "host-person": "hostPerson",
  "plugin-auth": "pluginAuth",
}

export interface AccountDangerTabProps {
  account: LocalAccountRecord
  accounts: LocalAccountRecord[]
  activeAccountId: string | null
}

type Phase = "idle" | "confirming" | "deleting"

export function AccountDangerTab({ account, accounts, activeAccountId }: AccountDangerTabProps) {
  const t = useTranslations("account.manage")
  const deleteAccount = useAccountStore((state) => state.deleteAccount)
  const [phase, setPhase] = useState<Phase>("idle")
  const [typed, setTyped] = useState("")
  const [error, setError] = useState<string | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const replacementAccountId =
    account.id === activeAccountId
      ? accounts.find((candidate) => candidate.id !== account.id)?.id
      : undefined
  const isLast = accounts.length <= 1
  const canDelete = !isLast && (account.id !== activeAccountId || Boolean(replacementAccountId))
  const nameMatches = typed.trim() === account.displayName.trim()

  const cancel = () => {
    setPhase("idle")
    setTyped("")
    setError(null)
  }

  const confirm = () => {
    if (!canDelete || !nameMatches) return
    setPhase("deleting")
    setError(null)
    void deleteAccount(account.id, {
      replacementAccountId,
      credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
    })
      .then((result) => {
        // The profile is gone either way. What must not be reported as a
        // clean delete is a cloud sign-in the app could not fully clear.
        const cleanup = result.cloudIdentity
        if (cleanup.failures.length > 0) {
          toast.warning(
            t("deleteCloudIdentityIncomplete", {
              steps: cleanup.failures
                .map((failure) => t(`cloudIdentityStep.${CLOUD_IDENTITY_STEP_KEY[failure.step]}`))
                .join(", "),
            })
          )
        }
        if (cleanup.tokensMayRemainLive) {
          toast.warning(t("deleteTokensMayRemainLive"))
        }
      })
      .catch((err) => {
        const message = toErrorMessage(err, t("operationFailed"))
        // Closing the dialog does not stop the deletion, and a cleanup that
        // fails after the account is gone leaves no tab to report in.
        if (!mountedRef.current) {
          toast.error(message)
          return
        }
        setError(message)
        setPhase("confirming")
      })
  }

  return (
    <div className="flex flex-col gap-3" data-testid="account-danger-tab">
      <div className="rounded-md border border-destructive/30 bg-destructive/5 p-3">
        <p className="text-sm font-medium text-destructive">{t("deleteHeading")}</p>
        <p className="mt-1 text-xs text-muted-foreground">
          {isLast ? t("deleteBlockedLast") : t("deleteHelp")}
        </p>
        <p
          className="mt-1.5 text-xs text-muted-foreground"
          data-testid="account-danger-cloud-scope"
        >
          {t("deleteCloudScopeNote")}
        </p>

        {phase === "deleting" ? (
          <p
            role="status"
            className="mt-3 flex items-center gap-2 text-xs text-muted-foreground"
            data-testid="account-danger-deleting"
          >
            <Spinner className="size-4" aria-hidden />
            {t("deleting", { name: account.displayName })}
          </p>
        ) : phase === "confirming" ? (
          <div className="mt-3 flex flex-col gap-2">
            <label className="text-xs text-muted-foreground" htmlFor="account-danger-confirm-input">
              {t("deleteConfirmPrompt", { name: account.displayName })}
            </label>
            <Input
              id="account-danger-confirm-input"
              value={typed}
              placeholder={t("deleteConfirmPlaceholder")}
              autoComplete="off"
              onChange={(event) => setTyped(event.target.value)}
              data-testid="account-danger-confirm-input"
            />
            {error ? (
              <p role="alert" className="text-xs text-destructive">
                {error}
              </p>
            ) : null}
            <div className="flex gap-2">
              <Button
                type="button"
                variant="destructive"
                size="sm"
                className="gap-2"
                disabled={!canDelete || !nameMatches}
                onClick={confirm}
                data-testid="account-danger-delete"
              >
                <Trash2Icon className="size-4" />
                {t(error ? "retryDelete" : "confirmDelete")}
              </Button>
              <Button type="button" variant="ghost" size="sm" onClick={cancel}>
                {t("cancel")}
              </Button>
            </div>
          </div>
        ) : (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="mt-3 gap-2"
            disabled={!canDelete}
            onClick={() => setPhase("confirming")}
            data-testid="account-danger-delete"
          >
            <Trash2Icon className="size-4" />
            {t("delete")}
          </Button>
        )}
      </div>
    </div>
  )
}

export default AccountDangerTab
