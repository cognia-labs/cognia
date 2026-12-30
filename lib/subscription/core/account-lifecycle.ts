import type { AppSettings, ChatSession, Character } from "@cognia/agent-config-types"

import { withoutCcswitchRelay } from "@/lib/ai/providers/ccswitch-relay-env"
import { getDb, withDbReopenRetry, type CogniaDB } from "@/lib/db/schema"
import { getSettings, saveSettings } from "@/lib/db/settings"
import { useSettingsStore } from "@/stores/settings/settings-store"
import type { ProviderId } from "@cognia/plugin-contract/types/subscription/index"

import {
  deleteAccount,
  getActiveAccount,
  listAccounts,
  saveAccount,
  setActiveAccount,
  type SubscriptionWriteOptions,
} from "./transport"
import type { Account } from "@cognia/plugin-contract/types/subscription/index"
import { notifySubscriptionChanged } from "./subscription-events"

export interface ProviderAccountReferences {
  sessions: Array<{ id: string; title: string }>
  characters: Array<{ id: string; name: string }>
  isDefault: boolean
  isActive: boolean
}

export interface DeleteProviderAccountInput {
  provider: ProviderId
  accountId: string
  replacementAccountId: string | null
  /** Also end the session at the provider. Off unless the user asks for it. */
  signOutRemotely?: boolean
}

export async function persistProviderAccount(
  provider: ProviderId,
  account: Account,
  options?: SubscriptionWriteOptions
): Promise<Account> {
  await saveAccount(provider, account, options)
  return account
}

interface ReferenceJournal {
  transitionAt: number
  sessionIds: string[]
  characterIds: string[]
  previousDefaultAccountIds?: AppSettings["defaultAccountIds"]
  /** `updatedAt` of the settings row this rewrite stored; absent when it left the row alone. */
  settingsUpdatedAt?: number
}

/** What a direct write of the settings row changed. */
interface DefaultAccountsWrite {
  defaultAccountIds: AppSettings["defaultAccountIds"]
  updatedAt: number
  /** `updatedAt` of the row it replaced. */
  replaced: number | undefined
}

export async function inspectProviderAccountReferences(
  provider: ProviderId,
  accountId: string
): Promise<ProviderAccountReferences> {
  const db = getDb()
  const [sessions, characters, settings, active] = await Promise.all([
    db.sessions.filter((session) => session.accountId === accountId).toArray(),
    db.characters.filter((character) => character.accountIdOverride === accountId).toArray(),
    getSettings(),
    getActiveAccount(provider),
  ])
  return {
    sessions: sessions.map(({ id, title }) => ({ id, title })),
    characters: characters.map(({ id, name }) => ({ id, name })),
    isDefault: settings.defaultAccountIds?.[provider] === accountId,
    isActive: active.activeAccountId === accountId,
  }
}

/**
 * Make an account the active one because the person chose it. A CC Switch relay
 * stands before every Anthropic account, so choosing one ends the relay. Token
 * refresh and failover move the pointer on their own and leave it alone.
 */
export async function activateProviderAccount(
  provider: ProviderId,
  accountId: string | null
): Promise<void> {
  await setActiveAccount(provider, accountId)
  if (provider !== "anthropic" || !accountId) return
  const saved = await saveSettings((current) => withoutCcswitchRelay(current))
  if (useSettingsStore.getState().settings) useSettingsStore.setState({ settings: saved })
}

export async function setProviderDefaultAccount(
  provider: ProviderId,
  accountId: string | null
): Promise<AppSettings> {
  const saved = await saveSettings((current) => {
    const defaultAccountIds = { ...current.defaultAccountIds }
    if (accountId) defaultAccountIds[provider] = accountId
    else delete defaultAccountIds[provider]
    return {
      ...(provider === "anthropic" && accountId ? withoutCcswitchRelay(current) : null),
      defaultAccountIds,
    }
  })
  if (useSettingsStore.getState().settings) useSettingsStore.setState({ settings: saved })
  notifySubscriptionChanged(provider)
  return saved
}

export async function deleteProviderAccount({
  provider,
  accountId,
  replacementAccountId,
  signOutRemotely = false,
}: DeleteProviderAccountInput): Promise<void> {
  const [accounts, references] = await Promise.all([
    listAccounts(provider),
    inspectProviderAccountReferences(provider, accountId),
  ])
  if (!accounts.some((account) => account.id === accountId)) {
    throw new Error(`Provider account ${accountId} no longer exists.`)
  }
  const remaining = accounts.filter((account) => account.id !== accountId)
  const normalizedReplacement = remaining.length === 0 ? null : replacementAccountId
  if (normalizedReplacement && !remaining.some((account) => account.id === normalizedReplacement)) {
    throw new Error(`Replacement account ${normalizedReplacement} is not available.`)
  }
  const hasReferences =
    references.sessions.length > 0 ||
    references.characters.length > 0 ||
    references.isDefault ||
    references.isActive
  if (remaining.length > 0 && hasReferences && !normalizedReplacement) {
    throw new Error("A replacement account is required while this account is still referenced.")
  }

  const journal = await rewriteReferences(provider, accountId, normalizedReplacement)
  try {
    await deleteAccount(provider, accountId, normalizedReplacement, signOutRemotely)
  } catch (deleteError) {
    try {
      await restoreReferences(provider, accountId, normalizedReplacement, journal)
    } catch (rollbackError) {
      throw new AggregateError(
        [deleteError, rollbackError],
        "Provider account deletion failed and its reference migration could not be fully rolled back."
      )
    }
    throw deleteError
  }
}

async function rewriteReferences(
  provider: ProviderId,
  accountId: string,
  replacementAccountId: string | null
): Promise<ReferenceJournal> {
  return withDbReopenRetry(async () => {
    const db = getDb()
    const transitionAt = Date.now()
    let written: DefaultAccountsWrite | undefined
    const journal = await db.transaction(
      "rw",
      db.sessions,
      db.characters,
      db.settings,
      async () => {
        const sessions = await db.sessions
          .filter((session) => session.accountId === accountId)
          .toArray()
        const characters = await db.characters
          .filter((character) => character.accountIdOverride === accountId)
          .toArray()
        const settings = await db.settings.get("singleton")

        await db.sessions
          .filter((session) => session.accountId === accountId)
          .modify((session: ChatSession) => {
            session.accountId = replacementAccountId ?? undefined
            session.updatedAt = transitionAt
          })
        await db.characters
          .filter((character) => character.accountIdOverride === accountId)
          .modify((character: Character) => {
            character.accountIdOverride = replacementAccountId ?? undefined
            character.updatedAt = transitionAt
          })

        if (settings && settings.defaultAccountIds?.[provider] === accountId) {
          const defaultAccountIds = { ...settings.defaultAccountIds }
          if (replacementAccountId) defaultAccountIds[provider] = replacementAccountId
          else delete defaultAccountIds[provider]
          written = await writeDefaultAccounts(db, settings, defaultAccountIds)
        }

        return {
          transitionAt,
          sessionIds: sessions.map(({ id }) => id),
          characterIds: characters.map(({ id }) => id),
          previousDefaultAccountIds: settings?.defaultAccountIds,
          settingsUpdatedAt: written?.updatedAt,
        }
      }
    )
    publishDefaultAccounts(written)
    return journal
  })
}

async function restoreReferences(
  provider: ProviderId,
  accountId: string,
  replacementAccountId: string | null,
  journal: ReferenceJournal
): Promise<void> {
  await withDbReopenRetry(async () => {
    const db = getDb()
    const rollbackAt = Date.now()
    let written: DefaultAccountsWrite | undefined
    await db.transaction("rw", db.sessions, db.characters, db.settings, async () => {
      for (const sessionId of journal.sessionIds) {
        const session = await db.sessions.get(sessionId)
        if (
          session?.updatedAt === journal.transitionAt &&
          session.accountId === (replacementAccountId ?? undefined)
        ) {
          await db.sessions.update(sessionId, { accountId, updatedAt: rollbackAt })
        }
      }
      for (const characterId of journal.characterIds) {
        const character = await db.characters.get(characterId)
        if (
          character?.updatedAt === journal.transitionAt &&
          character.accountIdOverride === (replacementAccountId ?? undefined)
        ) {
          await db.characters.update(characterId, {
            accountIdOverride: accountId,
            updatedAt: rollbackAt,
          })
        }
      }
      if (journal.settingsUpdatedAt !== undefined) {
        const settings = await db.settings.get("singleton")
        const expectedDefault = replacementAccountId ?? undefined
        if (
          settings?.updatedAt === journal.settingsUpdatedAt &&
          settings.defaultAccountIds?.[provider] === expectedDefault
        ) {
          written = await writeDefaultAccounts(db, settings, journal.previousDefaultAccountIds)
        }
      }
    })
    publishDefaultAccounts(written)
  })
}

async function writeDefaultAccounts(
  db: CogniaDB,
  stored: AppSettings,
  defaultAccountIds: AppSettings["defaultAccountIds"]
): Promise<DefaultAccountsWrite> {
  const replaced = stored.updatedAt
  const updatedAt = Math.max(Date.now(), (replaced ?? 0) + 1)
  await db.settings.put({ ...stored, defaultAccountIds, updatedAt })
  return { defaultAccountIds, updatedAt, replaced }
}

/**
 * Show a committed write. Only the fields it changed: the stored row holds no
 * credentials (ADR-0256), and the store's next save would keep that absence.
 */
function publishDefaultAccounts(written: DefaultAccountsWrite | undefined): void {
  const current = useSettingsStore.getState().settings
  if (!current || !written) return
  const { defaultAccountIds, updatedAt, replaced } = written
  useSettingsStore.setState({
    settings: {
      ...current,
      defaultAccountIds,
      // A store behind the replaced row keeps its older stamp, so the row
      // follower still brings in what it missed.
      ...(current.updatedAt === replaced ? { updatedAt } : {}),
    },
  })
}
