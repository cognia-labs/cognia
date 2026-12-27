/** @jest-environment jsdom */

import Dexie from "dexie"
import type { PluginBotDef } from "@cognia/plugin-contract/types/plugin/plugin-bot"
import type { WorkflowVersion } from "@cognia/plugin-contract/types/workflow/deployment"
import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { installBot } from "@/lib/db/bot-installations"
import {
  createIntegrationAccount,
  createIntegrationSubscription,
  updateIntegrationSubscription,
} from "@/lib/db/integrations"
import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { __resetBotsForTesting, registerBot } from "@/lib/plugin/registries/bot-registry"
import {
  countIntegrationAccountConsumers,
  type IntegrationAccountConsumers,
} from "./account-consumers"

const PLUGIN = "example-delivery"

const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(async () => {
  await restoreDb()
  __resetBotsForTesting()
})

function account(label: string) {
  return createIntegrationAccount(PLUGIN, {
    integrationId: "example",
    providerId: "example",
    authSessionId: `session-${label}`,
    remoteAccountId: label,
    label,
  })
}

function subscribe(accountId: string, inboxProjectionId?: string) {
  return createIntegrationSubscription(PLUGIN, {
    integrationId: "example",
    accountId,
    eventTypes: ["issue.updated"],
    inboxProjectionId,
  })
}

async function publish(
  id: string,
  params: Record<string, unknown>,
  overrides: { disabled?: boolean; status?: "active" | "disabled" } = {}
) {
  const accountId = getActiveAccountId()
  const definition = {
    id,
    nodes: [
      {
        id: "start",
        type: "trigger.integration.event",
        data: { params, disabled: overrides.disabled },
      },
    ],
    edges: [],
  } as unknown as WorkflowVersion["definition"]
  await getDb().workflowVersions.put({
    id: `version-${id}`,
    accountId,
    workflowId: id,
    sequence: 1,
    definition,
    digest: id,
    name: id,
    createdAt: 1,
  } as unknown as WorkflowVersion)
  await getDb().workflowDeployments.put({
    id: `deployment-${id}`,
    accountId,
    workflowId: id,
    environment: "production",
    versionId: `version-${id}`,
    revision: 1,
    status: overrides.status ?? "active",
    createdAt: 1,
    updatedAt: 1,
  })
}

async function installListener(id: string, integrationAccountId: string, paused = false) {
  const definition = {
    id: "triage",
    name: "Triage",
    version: "1.0.0",
    executor: "handler",
    triggers: [
      { id: "updated", kind: "event", source: "integration", types: ["issue.updated"] },
      { id: "asked", kind: "manual" },
    ],
  } as unknown as PluginBotDef
  registerBot("triage", { id: "acme:triage", definition, handler: jest.fn() }, { pluginId: "acme" })
  await installBot({
    id,
    definitionId: "acme:triage",
    definitionSource: "plugin",
    pinnedVersion: "1.0.0",
    scope: { kind: "account" },
    credentialBindings: { repo: { integrationAccountId } },
    now: 1,
  })
  if (paused) await getDb().botInstallations.update(id, { paused: true })
}

it("counts nothing for an account nobody listens to", async () => {
  const { id } = await account("Alone")
  expect(
    await countIntegrationAccountConsumers({
      id,
      pluginId: PLUGIN,
      integrationId: "example",
    })
  ).toEqual({ inbox: 0, workflows: 0, bots: 0 })
})

it("counts what the account feeds and leaves out what is off or listens elsewhere", async () => {
  const mine = await account("Mine")
  const other = await account("Other")

  await subscribe(mine.id, "updates")
  await subscribe(mine.id)
  const off = await subscribe(mine.id, "reviews")
  await updateIntegrationSubscription(PLUGIN, off.id, { enabled: false })
  await subscribe(other.id, "updates")

  await publish("any-account", {})
  await publish("this-account", {
    pluginId: PLUGIN,
    integrationId: "example",
    accountId: mine.id,
  })
  await publish("other-account", { accountId: other.id })
  await publish("other-plugin", { pluginId: "someone-else" })
  await publish("switched-off", {}, { status: "disabled" })
  await publish("disabled-trigger", {}, { disabled: true })

  await installListener("listens", mine.id)
  await installListener("paused", mine.id, true)
  await installListener("elsewhere", other.id)

  expect(await countIntegrationAccountConsumers(mine)).toEqual({ inbox: 1, workflows: 2, bots: 1 })
})

it("is counted again when a consumer changes while it is being watched", async () => {
  const mine = await account("Mine")
  await installListener("listens", mine.id)
  const counts: IntegrationAccountConsumers[] = []
  const watch = Dexie.liveQuery(() => countIntegrationAccountConsumers(mine)).subscribe({
    next: (count) => counts.push(count),
  })
  const reached = async (wanted: IntegrationAccountConsumers) => {
    const deadline = Date.now() + 5_000
    while (JSON.stringify(counts.at(-1)) !== JSON.stringify(wanted) && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 10))
    expect(counts.at(-1)).toEqual(wanted)
  }
  try {
    await reached({ inbox: 0, workflows: 0, bots: 1 })
    await publish("any-account", {})
    await reached({ inbox: 0, workflows: 1, bots: 1 })
    await subscribe(mine.id, "updates")
    await reached({ inbox: 1, workflows: 1, bots: 1 })
    await getDb().botInstallations.update("listens", { paused: true })
    await reached({ inbox: 1, workflows: 1, bots: 0 })
  } finally {
    watch.unsubscribe()
  }
})
