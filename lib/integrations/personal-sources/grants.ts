/**
 * What the person lets a briefing read at this moment: the sources they
 * switched on, and the connection each one goes through. A briefing reads for
 * a while and then waits for a model. Compared before the content is sent and
 * again where the report is stored, this tells whether a source was switched
 * off, disabled or pointed at another account meanwhile.
 */

import type { getDb } from "@/lib/db/schema"
import { sameValue } from "@/lib/utils/stable-json"
import type { RadarExternalSourcesSettings } from "@cognia/plugin-contract/types/radar/index"
import { isUsableMcpServer, PERSONAL_DATA_SOURCE_PRESETS, serverOfSource } from "./presets"

type Database = ReturnType<typeof getDb>

export interface PersonalSourceGrants {
  sources: RadarExternalSourcesSettings
  /** The connection of each source that is on and can be used, by a key that changes with it. */
  connections: Partial<Record<keyof RadarExternalSourcesSettings, string>>
}

/** The tables {@link readPersonalSourceGrants} reads, for a caller's transaction. */
export function personalSourceGrantTables(db: Database) {
  return [db.settings, db.mcpServers, db.adapterInstances]
}

export async function readPersonalSourceGrants(db: Database): Promise<PersonalSourceGrants> {
  const sources = (await db.settings.get("singleton"))?.attentionRadar?.externalSources ?? {}
  const on = PERSONAL_DATA_SOURCE_PRESETS.filter(({ id }) => sources[id] === true)
  const grants: PersonalSourceGrants = {
    sources: Object.fromEntries(on.map(({ id }) => [id, true])),
    connections: {},
  }
  if (on.length === 0) return grants
  const servers = await db.mcpServers.toArray()
  for (const { id } of on) {
    if (id === "lark") {
      const adapters = await db.adapterInstances.where("type").equals("lark").toArray()
      const enabled = adapters.filter((adapter) => adapter.enabled)
      if (enabled.length !== 1) continue
      const user = enabled[0].settings.connectedUser as
        { openId?: string; authorizationEpoch?: unknown } | undefined
      grants.connections.lark = JSON.stringify([
        enabled[0].id,
        user?.openId ?? null,
        user?.authorizationEpoch ?? null,
      ])
      continue
    }
    const server = serverOfSource(servers, id)
    if (isUsableMcpServer(server)) grants.connections[id] = `${server.id}@${server.updatedAt}`
  }
  return grants
}

/** Whether the person still lets a briefing read exactly what it read. */
export async function holdsPersonalSourceGrants(
  db: Database,
  grants: PersonalSourceGrants
): Promise<boolean> {
  return sameValue(grants, await readPersonalSourceGrants(db))
}
