/**
 * What uses an account, and so what stops with it.
 *
 * Workflows and Bots listen to the account itself. A subscription feeds only
 * the inbox conversation it names, so switching one off leaves them running.
 */

import { bindingsForInstalledBot } from "@/lib/bot/events/dispatch"
import { onBoundAccount } from "@/lib/bot/events/router"
import { botNotRunnableReason, resolveInstalledBot } from "@/lib/bot/installed-bot"
import { getBackupDestinationsSettings } from "@/lib/data/destinations/config"
import { listBotInstallations } from "@/lib/db/bot-installations"
import { listCapabilityGrants, listServiceConnections } from "@/lib/db/external-services"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import { listIntegrationSubscriptions } from "@/lib/db/integrations"
import { listIssueProjects } from "@/lib/db/issue-projects"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { readDeployedTriggerDefinitions } from "@/lib/workflow/runtime/trigger-subscriptions"
import { GITHUB_PLUGIN_ID } from "./github-account"
import { githubReadAccountsFor } from "./github-read-credential"
import { subscriptionBlock } from "./subscription-state"

export interface IntegrationAccountUse {
  kind: "plugin" | "bot" | "workflow" | "inbox" | "issues" | "backup"
  /** The same consumer has the same id, whichever stored account it was found through. */
  id: string
  /** The consumer's own name. Absent where there is only one of its kind. */
  name?: string
  /** `owner/name` of the repositories it is set up for, as far as its settings say. */
  repositories: string[]
}

export type UsedAccount = Pick<
  IntegrationAccountRow,
  "id" | "pluginId" | "integrationId" | "providerId" | "authSessionId" | "installation"
>

const REPOSITORY = /^[^/\s]+\/[^/\s]+$/
const repositories = (...values: unknown[]): string[] => [
  ...new Set(
    values.filter((value): value is string => typeof value === "string" && REPOSITORY.test(value))
  ),
]

/** Everything set up to work through this account, in the order the page shows it. */
export async function listIntegrationAccountUses(
  account: UsedAccount
): Promise<IntegrationAccountUse[]> {
  const uses = await Promise.all([
    plugins(account),
    bots(account),
    workflows(account),
    inbox(account),
    issues(account),
    backup(account),
  ])
  return uses.flat()
}

/** The plugin that owns the account and the ones a person let use it. */
async function plugins(account: UsedAccount): Promise<IntegrationAccountUse[]> {
  const projections = (await listServiceConnections({ pluginId: account.pluginId })).filter(
    ({ providerRef }) => providerRef.kind === "integration" && providerRef.accountId === account.id
  )
  const grants = await Promise.all(projections.map(({ id }) => listCapabilityGrants(id)))
  const ids = new Set(
    grants.flat().flatMap(({ consumerPluginId }) => (consumerPluginId ? [consumerPluginId] : []))
  )
  // GitHub's own integration only passes the account on to the others.
  if (account.pluginId === GITHUB_PLUGIN_ID) ids.delete(GITHUB_PLUGIN_ID)
  else ids.add(account.pluginId)
  return [...ids].sort().map((id) => ({ kind: "plugin", id, repositories: [] }))
}

async function inbox(account: UsedAccount): Promise<IntegrationAccountUse[]> {
  const subscriptions = (await listIntegrationSubscriptions(account.pluginId, account.id)).filter(
    (subscription) => subscription.inboxProjectionId && !subscriptionBlock(subscription, account)
  )
  if (!subscriptions.length) return []
  return [
    {
      kind: "inbox",
      id: "inbox",
      repositories: repositories(...subscriptions.map(({ resourceId }) => resourceId)),
    },
  ]
}

async function workflows(account: UsedAccount): Promise<IntegrationAccountUse[]> {
  const deployed = await readDeployedTriggerDefinitions()
  return deployed.flatMap(({ workflowId, definition }) => {
    if (definition.isTemplate || definition.isBuiltIn) return []
    const listening = definition.nodes.filter(
      (node) =>
        node.type === "trigger.integration.event" &&
        !node.data.disabled &&
        takesEventsOf(node.data.params as Record<string, unknown> | undefined, account)
    )
    if (!listening.length) return []
    return [
      {
        kind: "workflow" as const,
        id: workflowId,
        name: definition.name,
        repositories: repositories(
          ...listening.map((node) => (node.data.params as Record<string, unknown>)?.resourceId)
        ),
      },
    ]
  })
}

/** An empty field on the trigger means "any", as it does when an event arrives. */
function takesEventsOf(params: Record<string, unknown> = {}, account: UsedAccount): boolean {
  const accepts = (wanted: unknown, actual: string) => !wanted || wanted === actual
  return (
    accepts(params.pluginId, account.pluginId) &&
    accepts(params.integrationId, account.integrationId) &&
    accepts(params.accountId, account.id)
  )
}

async function bots(account: UsedAccount): Promise<IntegrationAccountUse[]> {
  const uses: IntegrationAccountUse[] = []
  for (const installation of await listBotInstallations({ status: "enabled" })) {
    const resolved = await resolveInstalledBot(installation)
    // A Bot whose plugin is still loading cannot say what it listens to yet.
    if (!resolved || botNotRunnableReason(installation, resolved)) continue
    const bound = Object.values(installation.credentialBindings).some(
      (binding) => binding.integrationAccountId === account.id
    )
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
    if (!bound && !listens) continue
    uses.push({
      kind: "bot",
      id: installation.id,
      name: resolved.definition.name,
      repositories: repositories(installation.config.repository),
    })
  }
  return uses
}

const isGithub = (account: UsedAccount) =>
  account.providerId === "github-pat" || account.providerId === "github-app"

/** Bound repositories whose issues are read with this account rather than another one. */
async function issues(account: UsedAccount): Promise<IntegrationAccountUse[]> {
  if (!isGithub(account)) return []
  const bound = repositories(
    ...(await listIssueProjects({})).flatMap(({ resources }) =>
      resources.map((resource) => resource.kind === "github-repo" && resource.repoFullName)
    )
  )
  const read: string[] = []
  for (const repository of bound) {
    const [reader] = await githubReadAccountsFor(repository, undefined, undefined, {
      localAuthorization: LOCAL_PERSON_RUN,
    })
    if (reader?.id === account.id) read.push(repository)
  }
  return read.length ? [{ kind: "issues", id: "issues", repositories: read }] : []
}

async function backup(account: UsedAccount): Promise<IntegrationAccountUse[]> {
  const { github } = await getBackupDestinationsSettings()
  if (
    !github?.enabled ||
    github.credential?.kind !== "auth-session" ||
    github.credential.providerId !== account.providerId ||
    github.credential.sessionId !== account.authSessionId
  )
    return []
  return [{ kind: "backup", id: "backup", repositories: repositories(github.repo) }]
}
