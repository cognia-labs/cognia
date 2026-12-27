/**
 * What stops when an account is switched off.
 *
 * An account feeds everything that listens to it. A subscription feeds only
 * the inbox conversation it names: workflows and Bots listen to the account,
 * so switching a subscription off leaves them running.
 */

import type { IntegrationAccount } from "@cognia/plugin-contract/types/plugin/plugin-integration"
import { bindingsForInstalledBot } from "@/lib/bot/events/dispatch"
import { onBoundAccount } from "@/lib/bot/events/router"
import { botNotRunnableReason, resolveInstalledBot } from "@/lib/bot/installed-bot"
import { listBotInstallations } from "@/lib/db/bot-installations"
import { listIntegrationSubscriptions } from "@/lib/db/integrations"
import { readDeployedTriggerDefinitions } from "@/lib/workflow/runtime/trigger-subscriptions"
import { subscriptionBlock } from "./subscription-state"

export interface IntegrationAccountConsumers {
  /** Subscriptions in use that open or continue an inbox conversation. */
  inbox: number
  /** Published workflows an event of this account can start. */
  workflows: number
  /** Running Bots that listen to this account. */
  bots: number
}

type AccountRef = Pick<IntegrationAccount, "id" | "pluginId" | "integrationId">

export async function countIntegrationAccountConsumers(
  account: AccountRef
): Promise<IntegrationAccountConsumers> {
  const [inbox, workflows, bots] = await Promise.all([
    countInboxSubscriptions(account),
    countWorkflows(account),
    countBots(account),
  ])
  return { inbox, workflows, bots }
}

async function countInboxSubscriptions(account: AccountRef): Promise<number> {
  const subscriptions = await listIntegrationSubscriptions(account.pluginId, account.id)
  return subscriptions.filter(
    (subscription) => subscription.inboxProjectionId && !subscriptionBlock(subscription, undefined)
  ).length
}

async function countWorkflows(account: AccountRef): Promise<number> {
  const deployed = await readDeployedTriggerDefinitions()
  return deployed.filter(
    ({ definition }) =>
      !definition.isTemplate &&
      !definition.isBuiltIn &&
      definition.nodes.some(
        (node) =>
          node.type === "trigger.integration.event" &&
          !node.data.disabled &&
          takesEventsOf(node.data.params as Record<string, unknown> | undefined, account)
      )
  ).length
}

/** An empty field on the trigger means "any", as it does when an event arrives. */
function takesEventsOf(params: Record<string, unknown> = {}, account: AccountRef): boolean {
  const accepts = (wanted: unknown, actual: string) => !wanted || wanted === actual
  return (
    accepts(params.pluginId, account.pluginId) &&
    accepts(params.integrationId, account.integrationId) &&
    accepts(params.accountId, account.id)
  )
}

async function countBots(account: AccountRef): Promise<number> {
  let bots = 0
  for (const installation of await listBotInstallations({ status: "enabled" })) {
    const resolved = await resolveInstalledBot(installation)
    // A Bot whose plugin is still loading cannot say what it listens to yet.
    if (!resolved || botNotRunnableReason(installation, resolved)) continue
    const listens = bindingsForInstalledBot(resolved).some(
      (binding) =>
        binding.trigger.kind === "event" &&
        binding.trigger.source === "integration" &&
        onBoundAccount(binding, {
          source: "integration",
          type: "",
          integrationAccountId: account.id,
        })
    )
    if (listens) bots += 1
  }
  return bots
}
