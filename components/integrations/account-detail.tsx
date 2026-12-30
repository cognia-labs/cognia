"use client"

import { useState } from "react"
import { ChevronLeftIcon } from "lucide-react"
import { useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import type { IntegrationAccountLane } from "@/lib/integrations/account-groups"
import {
  GITHUB_PAT_PROVIDER_ID,
  isUnverifiedGithubAccount,
} from "@/lib/integrations/github-account"

import { AccountBoard } from "./account-board"
import { AccountEvents } from "./account-events"
import { AccountNotices } from "./account-notices"
import { AccountPermissions } from "./account-permissions"
import { IntegrationAccountRemovalDialog } from "./account-removal-dialog"
import type { ConnectRequest } from "./connect-sheet"
import { integrationEntryOf, type IntegrationEntry } from "./integration-labels"
import { useAccountActions } from "./use-account-actions"
import { useAccountLanes, type ShownAccount } from "./use-integration-accounts"

export interface AccountDetailProps {
  shown: ShownAccount
  entries: readonly IntegrationEntry[]
  /** Subscriptions to this account, whether they are on or not. */
  subscriptions: number
  /** Integrations run on this device; elsewhere the page only shows them. */
  runsHere: boolean
  onConnect: (request: ConnectRequest) => void
  onSubscribe: () => void
  /** Leads back to the list where the two do not fit side by side. */
  onBack?: () => void
}

/** One account: what it is made of, what works through it, and what it may do. */
export function AccountDetail({
  shown: { group, condition },
  entries,
  subscriptions,
  runsHere,
  onConnect,
  onSubscribe,
  onBack,
}: AccountDetailProps) {
  const t = useTranslations("integrations")
  const lanes = useAccountLanes(group)
  const actions = useAccountActions(group)
  const [removing, setRemoving] = useState(false)
  const { account, connection, rows } = group
  const definition = integrationEntryOf(entries, account)?.definition
  const paused = condition.kind === "paused"
  const check = actions.canCheck && !paused ? () => void actions.check() : undefined
  // An App has one key, which is replaced and never joined by another.
  const addToken =
    connection?.providerId === GITHUB_PAT_PROVIDER_ID
      ? () => onConnect({ kind: "add-token", group })
      : undefined

  function replaceToken(keyId: string) {
    const token = connection?.keys.find(({ id }) => id === keyId)
    if (token) onConnect({ kind: "replace-token", group, token })
  }

  function tokenActions({ id, key }: IntegrationAccountLane) {
    if (!key) return undefined
    return {
      check: () => void actions.checkToken(id),
      replace: () => replaceToken(id),
      remove: async () => void (await actions.removeToken(id)),
      stateOwner: async (reach: Parameters<typeof actions.stateTokenOwner>[1]) =>
        void (await actions.stateTokenOwner(id, reach)),
    }
  }

  return (
    <div className="mx-auto w-full max-w-[62.5rem] px-3.5 pt-3 pb-12 sm:px-5 sm:pt-4.5 lg:px-7 lg:pt-5.5">
      {onBack && (
        <Button variant="ghost" size="sm" className="mb-2 -ml-2" onClick={onBack}>
          <ChevronLeftIcon aria-hidden />
          {t("list.back")}
        </Button>
      )}
      <div className="mb-4 grid gap-2.5 empty:hidden">
        <AccountNotices
          group={group}
          condition={condition}
          lanes={lanes}
          asking={actions.asking.size > 0}
          {...(runsHere
            ? {
                onReplaceToken: replaceToken,
                onAddToken: addToken,
                onSignIn: () => onConnect({ kind: "sign-in", account }),
                onCheck: check,
                onResume: () => void actions.setEnabled(true),
              }
            : {})}
        />
      </div>
      <AccountBoard
        group={group}
        condition={condition}
        lanes={lanes}
        icon={definition?.icon}
        asking={actions.asking}
        actions={
          runsHere
            ? {
                check,
                addToken: paused ? undefined : addToken,
                token: tokenActions,
                togglePaused: () => void actions.setEnabled(paused),
                remove: () => setRemoving(true),
              }
            : undefined
        }
      />
      {!isUnverifiedGithubAccount(account) && condition.kind !== "removing" && (
        <>
          <AccountPermissions group={group} entries={entries} canChange={runsHere} />
          <AccountEvents
            group={group}
            entries={entries}
            subscriptions={subscriptions}
            runsHere={runsHere}
            onSubscribe={onSubscribe}
          />
        </>
      )}
      {removing && (
        <IntegrationAccountRemovalDialog
          accounts={rows}
          onClose={() => setRemoving(false)}
          onPause={paused ? undefined : () => void actions.setEnabled(false)}
        />
      )}
    </div>
  )
}
