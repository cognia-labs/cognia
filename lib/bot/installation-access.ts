/**
 * What a plugin may know about its installed Bots while none of them runs.
 *
 * A run is the usual way in (`ctx.bots.getInstallation`), but a Bot that was
 * switched off or lost its account gets no further run, so a view showing what
 * the Bot read would never learn that the access is gone.
 *
 * The answer is derived from the stored rows and watched there. An account is
 * switched, suspended or removed from many places, and a notice each of them
 * had to send would be missed by the next one. A write from another tab, or
 * one that went by while the app slept, arrives the same way.
 *
 * Like the run's snapshot it never names the account in a slot. The revision
 * stands in for it, so a switch from one account to another shows.
 */

import Dexie from "dexie"
import { loggers } from "@cognia/logging"
import type {
  BotCredentialSlotAccess,
  BotInstallationAccess,
} from "@cognia/plugin-contract/types/bot/api"
import type { PluginBotDef } from "@cognia/plugin-contract/types/plugin/plugin-bot"
import { defaultsFromConfigSchema } from "@/lib/bot/config/resolve-effective"
import type { BotCredentialBinding, BotInstallationRow } from "@/lib/db/bot-types"
import type { AdapterInstanceRow } from "@/lib/db/connector-types"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import { getDb } from "@/lib/db/schema"
import { isUnverifiedGithubAccount } from "@/lib/integrations/github-account"
import { runsHere } from "@/lib/placement/ownership"
import { sha256String } from "@/lib/utils/hash"

const log = loggers.scheduler

interface AccessRows {
  installations: BotInstallationRow[]
  accounts: Map<string, IntegrationAccountRow>
  adapters: Map<string, AdapterInstanceRow>
}

const present = <T extends { id: string }>(rows: (T | undefined)[]) =>
  new Map(rows.flatMap((row) => (row ? [[row.id, row] as const] : [])))

/** Database reads only: a live query loses track of what it read across any other await. */
async function readRows(pluginId: string): Promise<AccessRows> {
  const db = getDb()
  const rows = await db.botInstallations.where("definitionId").startsWith(`${pluginId}:`).toArray()
  const installations = rows.filter(
    (row) => row.definitionSource === "plugin" && !row.syncedFromHost && runsHere(row.owner)
  )
  const bindings = installations.flatMap((row) => Object.values(row.credentialBindings))
  const ids = (key: "integrationAccountId" | "adapterId") => [
    ...new Set(bindings.flatMap((binding) => binding[key] ?? [])),
  ]
  const [accounts, adapters] = await Promise.all([
    db.integrationAccounts.bulkGet(ids("integrationAccountId")),
    db.adapterInstances.bulkGet(ids("adapterId")),
  ])
  return { installations, accounts: present(accounts), adapters: present(adapters) }
}

async function slotAccess(
  installationId: string,
  id: string,
  binding: BotCredentialBinding | undefined,
  { accounts, adapters }: AccessRows
): Promise<BotCredentialSlotAccess> {
  const held = binding?.integrationAccountId ?? binding?.adapterId
  if (!held) return { id, bound: false, usable: false }
  const account = accounts.get(held)
  const usable = binding?.integrationAccountId
    ? !!account?.enabled &&
      account.health !== "revoked" &&
      !account.installation &&
      !isUnverifiedGithubAccount(account)
    : !!adapters.get(held)?.enabled
  // The remote id as well: one stored account can be signed in to as somebody else.
  const identity = [installationId, id, held, account?.remoteAccountId ?? null]
  return { id, bound: true, usable, revision: await sha256String(JSON.stringify(identity)) }
}

async function project(
  pluginId: string,
  bots: readonly PluginBotDef[],
  rows: AccessRows
): Promise<BotInstallationAccess[]> {
  return Promise.all(
    rows.installations.map(async (row) => {
      // The manifest, not the registry: it is known before the Bots register.
      const bot = bots.find(({ id }) => `${pluginId}:${id}` === row.definitionId)
      const slots =
        bot?.requires?.credentials?.map(({ id }) => id) ?? Object.keys(row.credentialBindings)
      return {
        id: row.id,
        definitionId: row.definitionId,
        status: row.status,
        paused: row.paused === true,
        scope: row.scope,
        config: { ...defaultsFromConfigSchema(bot?.configSchema), ...row.config },
        credentialSlots: await Promise.all(
          slots.map((id) => slotAccess(row.id, id, row.credentialBindings[id], rows))
        ),
      }
    })
  )
}

/** This plugin's Bots installed on this Host, as they stand now. */
export async function listBotInstallationAccess(
  pluginId: string,
  bots: readonly PluginBotDef[]
): Promise<BotInstallationAccess[]> {
  return project(pluginId, bots, await readRows(pluginId))
}

/**
 * Call `listener` with the current list, then with the whole list again after
 * each change to it. Returns the unsubscribe.
 */
export function watchBotInstallationAccess(
  pluginId: string,
  bots: readonly PluginBotDef[],
  listener: (installations: BotInstallationAccess[]) => unknown
): () => void {
  let active = true
  let latest = 0
  let reported: string | undefined
  const failed = (error: unknown) =>
    log.warn?.("bot installation access: update failed", {
      pluginId,
      error: error instanceof Error ? error.message : String(error),
    })

  const report = async (rows: AccessRows) => {
    const turn = ++latest
    const installations = await project(pluginId, bots, rows)
    // A newer read overtook this one, or nobody listens any more.
    if (!active || turn !== latest) return
    const state = JSON.stringify(installations)
    if (state === reported) return
    reported = state
    await listener(installations)
  }

  // `Dexie.liveQuery` rather than a named import: see the note in
  // `lib/workflow/runtime/desktop-event-trigger.ts` on Dexie's CJS build.
  const subscription = Dexie.liveQuery(() => readRows(pluginId)).subscribe({
    next: (rows: AccessRows) => void report(rows).catch(failed),
    error: failed,
  })
  return () => {
    active = false
    subscription.unsubscribe()
  }
}
