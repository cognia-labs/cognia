import { resolveInstalledBot } from "@/lib/bot/installed-bot"
import { getDb } from "@/lib/db/schema"

/** Display names by workflow id and Bot installation id. A removed one has none. */
export async function loadEventTargetNames(ids: {
  workflows: Iterable<string>
  bots: Iterable<string>
}): Promise<Map<string, string>> {
  const names = new Map<string, string>()
  for (const workflow of await getDb().workflows.bulkGet([...new Set(ids.workflows)])) {
    if (workflow) names.set(workflow.id, workflow.name)
  }
  for (const installation of await getDb().botInstallations.bulkGet([...new Set(ids.bots)])) {
    if (!installation) continue
    const bot = await resolveInstalledBot(installation)
    names.set(installation.id, bot?.definition.name ?? installation.definitionId)
  }
  return names
}
