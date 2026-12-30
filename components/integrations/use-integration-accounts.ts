"use client"

import { useMemo } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { useNow } from "next-intl"

import { listAuthConnections } from "@/lib/db/auth-connections"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import { isIntegrationAccountRemovalPending } from "@/lib/db/integrations"
import {
  listIntegrationAccountUses,
  type IntegrationAccountUse,
} from "@/lib/integrations/account-consumers"
import {
  accountCondition,
  accountLanes,
  groupIntegrationAccounts,
  type IntegrationAccountGroup,
} from "@/lib/integrations/account-groups"
import { GITHUB_APP_PROVIDER_ID, GITHUB_PAT_PROVIDER_ID } from "@/lib/integrations/github-account"
import type { ShownCondition } from "./account-condition"

export interface ShownAccount {
  group: IntegrationAccountGroup
  condition: ShownCondition
}

/** The stored accounts as people know them, each with the state to show first. */
export function useIntegrationAccounts(
  /** Undefined while they are read. */
  accounts: readonly IntegrationAccountRow[] | undefined
): ShownAccount[] | undefined {
  const connections = useLiveQuery(
    async () => [
      ...(await listAuthConnections(GITHUB_PAT_PROVIDER_ID)),
      ...(await listAuthConnections(GITHUB_APP_PROVIDER_ID)),
    ],
    []
  )
  const ids = accounts?.map(({ id }) => id).join(" ") ?? ""
  const removing = useLiveQuery(async () => {
    const pending = await Promise.all(
      ids.split(" ").map(async (id) => ((await isIntegrationAccountRemovalPending(id)) ? id : ""))
    )
    return new Set(pending.filter(Boolean))
  }, [ids])
  const groups = useMemo(
    () => accounts && connections && groupIntegrationAccounts(accounts, connections),
    [accounts, connections]
  )
  // A wait that GitHub asked for ends without anything being written.
  const now = useNow({ updateInterval: 5_000 }).getTime()
  return useMemo(
    () =>
      groups?.map((group) => ({
        group,
        condition: group.rows.every(({ id }) => removing?.has(id))
          ? ({ kind: "removing" } as const)
          : accountCondition(group, now),
      })),
    [groups, removing, now]
  )
}

const NO_USES: ReadonlyMap<string, IntegrationAccountUse[]> = new Map()

/** What one account is made of and what each part of it feeds. */
export function useAccountLanes(group: IntegrationAccountGroup) {
  const key = group.rows.map((row) => row.id).join(" ")
  const uses = useLiveQuery(
    async () =>
      new Map(
        await Promise.all(
          group.rows.map(
            async (row) =>
              // A list that cannot be read must not take the account off the page.
              [row.id, await listIntegrationAccountUses(row).catch(() => [])] as const
          )
        )
      ),
    // The rows are read again when one of them changes; the ids alone say which.
    [key, group.rows]
  )
  const now = useNow({ updateInterval: 5_000 }).getTime()
  return useMemo(() => accountLanes(group, uses ?? NO_USES, now), [group, uses, now])
}
