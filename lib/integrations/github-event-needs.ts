import type { IntegrationAccount } from "@cognia/plugin-contract/types/plugin/plugin-integration"
import { listBotInstallations } from "@/lib/db/bot-installations"
import { resolveWorkflowTargets } from "./event-targets"
import { getRegisteredIntegration } from "./registry"

/** The webhook events that refresh a repository's issue board. */
const BOARD_EVENTS = new Set(["issues", "issue_comment"])

/**
 * Which of a repository's webhook `events` a workflow, a Bot or the issue
 * board here listens to. Whatever cannot be told is counted as needed: an
 * event too many costs a delivery, a missing one stops somebody's automation.
 */
export async function neededRepositoryEvents(
  account: IntegrationAccount,
  repoFullName: string,
  events: string[]
): Promise<Set<string>> {
  const definition = getRegisteredIntegration(account.pluginId, account.integrationId)?.definition
  if (!definition) return new Set(events)
  const needed = new Set<string>()
  const [bots, boards] = await Promise.all([botListener(account), hasIssueBoard(repoFullName)])
  for (const event of events) {
    const types = definition.eventTypes
      .map((declared) => declared.id)
      .filter((id) => id.startsWith(`${event}.`))
    const listened = await Promise.all(
      types.map(async (eventType) => bots(eventType) || (await startsWorkflow(eventType)))
    )
    if (types.length === 0 || listened.includes(true) || (boards && BOARD_EVENTS.has(event))) {
      needed.add(event)
    }
  }
  return needed

  async function startsWorkflow(eventType: string): Promise<boolean> {
    const now = new Date().toISOString()
    const { targets } = await resolveWorkflowTargets({
      schemaVersion: 1,
      id: "probe",
      deliveryId: "probe",
      pluginId: account.pluginId,
      integrationId: account.integrationId,
      accountId: account.id,
      eventType,
      resource: { kind: "repository", id: repoFullName, name: repoFullName },
      occurredAt: now,
      receivedAt: now,
      payload: {},
    })
    return targets.length > 0
  }
}

/** Whether any installed Bot, switched on or not, listens to an event type of this account. */
async function botListener(account: IntegrationAccount): Promise<(eventType: string) => boolean> {
  const [{ bindingsForInstalledBot }, { onBoundAccount, triggerListens }, { resolveInstalledBot }] =
    await Promise.all([
      import("@/lib/bot/events/dispatch"),
      import("@/lib/bot/events/router"),
      import("@/lib/bot/installed-bot"),
    ])
  const installed = await Promise.all(
    (await listBotInstallations()).map((bot) => resolveInstalledBot(bot))
  )
  // One whose plugin is not loaded cannot say what it listens to.
  if (installed.includes(null)) return () => true
  const bindings = installed.flatMap((bot) => (bot ? bindingsForInstalledBot(bot) : []))
  return (type) => {
    const query = { source: "integration" as const, type, integrationAccountId: account.id }
    return bindings.some(
      (binding) => onBoundAccount(binding, query) && triggerListens(binding.trigger, query)
    )
  }
}

async function hasIssueBoard(repoFullName: string): Promise<boolean> {
  const { reconcileIssueSyncRegistrations } = await import("@/lib/issues/sync/runtime")
  const { mirror, imported } = await reconcileIssueSyncRegistrations()
  const repository = repoFullName.toLowerCase()
  return (
    mirror.some((binding) => binding.repoFullName.toLowerCase() === repository) ||
    imported.some(
      (binding) => binding.providerId === "github" && binding.key.toLowerCase() === repository
    )
  )
}
