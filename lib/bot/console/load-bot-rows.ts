/**
 * The console rows of every installation this machine runs, read from the
 * store. The page and the Host's answer to a paired device both come from
 * here, so the two show the same Bot the same way.
 */

import { buildBotRows, type BotConsoleRow } from "@/lib/bot/console/bot-rows"
import { resolveInstalledBot } from "@/lib/bot/installed-bot"
import { listAdapterInstances } from "@/lib/db/adapter-instances"
import { countBotDeliveries } from "@/lib/db/bot-event-deliveries"
import { listBotInstallations } from "@/lib/db/bot-installations"

export async function loadBotRows(): Promise<BotConsoleRow[]> {
  const [installations, adapters] = await Promise.all([
    listBotInstallations(),
    listAdapterInstances(),
  ])
  const adapterTypes = adapters.map((adapter) => adapter.type)
  return buildBotRows(
    await Promise.all(
      installations
        // A row mirrored from a Host is that Host's to show.
        .filter((installation) => !installation.syncedFromHost)
        .map(async (installation) => ({
          installation,
          adapterTypes,
          resolved: await resolveInstalledBot(installation),
          deadLetters: await countBotDeliveries(installation.id, "deadletter"),
        }))
    )
  )
}
