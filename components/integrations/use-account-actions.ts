"use client"

import { useCallback, useState } from "react"
import { useFormatter, useTranslations } from "next-intl"
import { toast } from "sonner"

import type { AuthKeyReach } from "@/lib/db/auth-connections"
import { updateIntegrationAccount } from "@/lib/db/integrations"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import type { IntegrationAccountGroup } from "@/lib/integrations/account-groups"
import { recheckUnverifiedGithubAccount } from "@/lib/integrations/github-account-upgrade"
import {
  GithubTokenError,
  recheckGithubToken,
  removeGithubToken,
  stateGithubTokenReach,
} from "@/lib/integrations/github-connection"
import { isUnverifiedGithubAccount } from "@/lib/integrations/github-account"
import { checkIntegrationAccountHealth } from "@/lib/integrations/providers"

/** A click is one person's own request, and each check is one request to the service. */
const BY_PERSON = { localAuthorization: LOCAL_PERSON_RUN } as const

/** What a person can do to one account, with its outcome as a message. */
export function useAccountActions(group: IntegrationAccountGroup) {
  const t = useTranslations("integrations")
  const format = useFormatter()
  const [asking, setAsking] = useState<ReadonlySet<string>>(() => new Set())
  const { account, connection, rows } = group

  const explain = useCallback(
    (error: unknown) => {
      if (!(error instanceof GithubTokenError)) return t("token.result.failed")
      if (error.problem === "offline") return t("token.result.offline")
      if (error.problem === "paused" && error.detail.until)
        return t("token.result.paused", {
          time: format.dateTime(new Date(error.detail.until), { timeStyle: "short" }),
        })
      return t("token.result.unclear")
    },
    [format, t]
  )

  /** Marks the credentials being asked about while `ask` runs. */
  async function during(ids: string[], ask: () => Promise<void>) {
    setAsking(new Set(ids))
    try {
      await ask()
    } catch (error) {
      toast.error(explain(error))
    } finally {
      setAsking(new Set())
    }
  }

  async function attempt(work: () => Promise<unknown>, done?: string): Promise<boolean> {
    try {
      await work()
      if (done) toast.success(done)
      return true
    } catch {
      toast.error(t("token.result.failed"))
      return false
    }
  }

  function checkTokens(ids: string[]) {
    return during(ids, async () => {
      let refused = 0
      // One after the other: GitHub counts sign-ins that come at once against the person.
      for (const id of ids)
        if ((await recheckGithubToken(connection!.id, id, BY_PERSON)) === "refused") refused += 1
      if (refused) toast.error(t("token.result.refused"))
      else toast.success(t("token.result.valid", { count: ids.length }))
    })
  }

  function check() {
    if (connection)
      return checkTokens(
        // A refused token is only sent again when a person asks for that one.
        connection.keys.filter(({ status }) => status === "valid").map(({ id }) => id)
      )
    return during([group.id], async () => {
      if (isUnverifiedGithubAccount(account)) {
        const answer = await recheckUnverifiedGithubAccount(account.id)
        if (answer === "refused") toast.error(t("token.result.refused"))
        else toast.success(t("token.result.valid", { count: 1 }))
        return
      }
      const { health } = await checkIntegrationAccountHealth(
        account.pluginId,
        account.id,
        BY_PERSON
      )
      // Anything else is said on the page, with what to do about it.
      if (health === "healthy") toast.success(t("token.result.accountOk"))
    })
  }

  return {
    asking,
    check,
    /** Whether `check` has a credential it may send. */
    canCheck: connection
      ? connection.keys.some(({ status }) => status === "valid")
      : !isUnverifiedGithubAccount(account) || account.health !== "revoked",
    checkToken: (id: string) => checkTokens([id]),
    removeToken: (id: string) =>
      attempt(() => removeGithubToken(connection!.id, id), t("token.result.removed")),
    stateTokenOwner: (id: string, reach: AuthKeyReach) =>
      attempt(() => stateGithubTokenReach(connection!.id, id, reach)),
    setEnabled: async (enabled: boolean) => {
      try {
        for (const row of rows) await updateIntegrationAccount(row.pluginId, row.id, { enabled })
      } catch {
        toast.error(t("accounts.switchFailed"))
      }
    },
  }
}

export type AccountActions = ReturnType<typeof useAccountActions>
