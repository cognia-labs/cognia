/**
 * Stored accounts as a person knows them (ADR-0287).
 *
 * Accounts that joined one GitHub connection stay separate rows, because
 * subscriptions, webhooks and Bots name them. To a person they are one account
 * with several tokens, and each token feeds the consumers whose repositories
 * the Host would open with it.
 */
import type { AuthConnectionKey, AuthConnectionRow } from "@/lib/db/auth-connections"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import { ConnectionKeyUnavailable, selectConnectionKey } from "@/lib/plugin/auth/connection-keys"
import type { IntegrationAccountUse } from "./account-consumers"
import {
  GITHUB_APP_PROVIDER_ID,
  GITHUB_CHECK_PAUSED,
  GITHUB_TOKEN_REFUSED,
  githubCheckPausedUntil,
  isGithubProvider,
  isUnverifiedGithubAccount,
} from "./github-account"

export interface IntegrationAccountGroup {
  /** The oldest row's id. A link to any of the rows finds the group. */
  id: string
  /** The oldest row: it says how the account is named and how it is doing. */
  account: IntegrationAccountRow
  rows: IntegrationAccountRow[]
  /** The GitHub person or App installation behind the rows, once it is known. */
  connection?: AuthConnectionRow & { keys: AuthConnectionKey[] }
}

const hasKeys = (
  row: AuthConnectionRow | undefined
): row is AuthConnectionRow & { keys: AuthConnectionKey[] } => !!row?.keys

/** Groups the rows by connection, in the order the accounts were added. */
export function groupIntegrationAccounts(
  accounts: readonly IntegrationAccountRow[],
  connections: readonly AuthConnectionRow[]
): IntegrationAccountGroup[] {
  const groups = new Map<string, IntegrationAccountGroup>()
  for (const account of [...accounts].sort(
    (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)
  )) {
    const connection = isGithubProvider(account.providerId)
      ? connections.find(({ id }) => id === account.connectionId)
      : undefined
    const key = connection?.id ?? account.id
    const group = groups.get(key)
    if (group) group.rows.push(account)
    else
      groups.set(key, {
        id: account.id,
        account,
        rows: [account],
        ...(hasKeys(connection) ? { connection } : {}),
      })
  }
  return [...groups.values()]
}

export type IntegrationAccountCondition =
  /** A person switched every row off. */
  | { kind: "paused" }
  /** From an earlier version; GitHub has not said who it belongs to. */
  | { kind: "checking" }
  /** Asked, but GitHub's answer did not say. */
  | { kind: "unclear" }
  /** The service no longer accepts some or all of the credentials. */
  | { kind: "refused"; count: number }
  /** The person removed the last token. */
  | { kind: "no-token" }
  /** The service asked to wait. */
  | { kind: "waiting"; until: number }
  /** Usable in part, or not until the person looks at it. */
  | { kind: "attention" }
  /** Nobody has checked it yet. */
  | { kind: "unknown" }
  | { kind: "ok" }

/** The one thing about the account a person has to know first. */
export function accountCondition(
  { account, rows, connection }: IntegrationAccountGroup,
  now: number
): IntegrationAccountCondition {
  if (rows.every((row) => !row.enabled)) return { kind: "paused" }
  if (isUnverifiedGithubAccount(account)) {
    // What an earlier version said about an App is open until its key has moved.
    const answered =
      account.providerId !== GITHUB_APP_PROVIDER_ID || account.status?.code === GITHUB_TOKEN_REFUSED
    if (account.health === "revoked" && answered) return { kind: "refused", count: 1 }
    const until = githubCheckPausedUntil(account)
    if (until > now) return { kind: "waiting", until }
    const { code } = account.status ?? {}
    return {
      kind: code?.startsWith("github-") && code !== GITHUB_CHECK_PAUSED ? "unclear" : "checking",
    }
  }
  if (connection) {
    if (!connection.keys.length) return { kind: "no-token" }
    const refused = connection.keys.filter((key) => key.status === "rejected").length
    if (refused) return { kind: "refused", count: refused }
    if ((connection.pausedUntil ?? 0) > now)
      return { kind: "waiting", until: connection.pausedUntil! }
  }
  if (account.installation || rows.some((row) => row.health === "degraded"))
    return { kind: "attention" }
  if (account.health === "revoked") return { kind: "refused", count: 1 }
  return { kind: account.health === "unknown" ? "unknown" : "ok" }
}

export interface IntegrationAccountLane {
  id: string
  /** The token of a confirmed GitHub person, or an App's private key. */
  key?: AuthConnectionKey
  state: "ok" | "refused" | "waiting" | "checking" | "off"
  uses: IntegrationAccountUse[]
}

const LANE_STATE = {
  paused: "off",
  "no-token": "off",
  checking: "checking",
  unclear: "checking",
  unknown: "ok",
  attention: "ok",
  ok: "ok",
  refused: "refused",
  waiting: "waiting",
} as const satisfies Record<IntegrationAccountCondition["kind"], IntegrationAccountLane["state"]>

/** Which token the Host would open for a repository, or for no particular one. */
function keyFor(
  row: IntegrationAccountRow,
  { keys, accountLabel }: { keys: AuthConnectionKey[]; accountLabel: string },
  repository: string | undefined
): string {
  try {
    return selectConnectionKey(
      keys,
      {
        ...(repository ? { owner: repository.split("/")[0] } : {}),
        access: "read",
        ...(row.connectionKeyId ? { preferKeyId: row.connectionKeyId } : {}),
      },
      accountLabel
    ).id
  } catch (error) {
    if (error instanceof ConnectionKeyUnavailable && error.keyId) return error.keyId
    return keys[0].id
  }
}

/** Adds a consumer, or its repositories when the same one is listed already. */
function addUse(uses: IntegrationAccountUse[], use: IntegrationAccountUse): void {
  const listed = uses.find(({ kind, id }) => kind === use.kind && id === use.id)
  if (!listed) uses.push({ ...use, repositories: [...use.repositories] })
  else listed.repositories = [...new Set([...listed.repositories, ...use.repositories])]
}

/**
 * What the account is made of, one lane per credential, with what each one
 * feeds. A consumer with repositories of several owners appears once per token.
 */
export function accountLanes(
  group: IntegrationAccountGroup,
  /** The consumers of each row, by the row's id. */
  usesOf: ReadonlyMap<string, readonly IntegrationAccountUse[]>,
  now: number
): IntegrationAccountLane[] {
  const condition = accountCondition(group, now)
  const { account, connection, rows } = group
  const lane = (id: string, state: IntegrationAccountLane["state"], key?: AuthConnectionKey) => ({
    id,
    state,
    ...(key ? { key } : {}),
    uses: [] as IntegrationAccountUse[],
  })
  if (!connection) {
    const only = lane(group.id, LANE_STATE[condition.kind])
    for (const row of rows) for (const use of usesOf.get(row.id) ?? []) addUse(only.uses, use)
    return [only]
  }
  const lanes = connection.keys.map((key) =>
    lane(
      key.id,
      // GitHub gives no token for an installation that is suspended or gone.
      condition.kind === "paused" || account.installation
        ? "off"
        : key.status === "rejected"
          ? "refused"
          : (connection.pausedUntil ?? 0) > now
            ? "waiting"
            : "ok",
      key
    )
  )
  if (!lanes.length) return []
  for (const row of rows)
    for (const use of usesOf.get(row.id) ?? [])
      for (const repository of use.repositories.length ? use.repositories : [undefined])
        addUse(lanes.find(({ id }) => id === keyFor(row, connection, repository))!.uses, {
          ...use,
          repositories: repository ? [repository] : [],
        })
  return lanes
}
