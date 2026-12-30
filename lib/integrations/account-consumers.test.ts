/** @jest-environment jsdom */

import Dexie from "dexie"
import type { ServiceConnection } from "@cognia/plugin-contract/types/external-service"
import type { PluginBotDef } from "@cognia/plugin-contract/types/plugin/plugin-bot"
import type { WorkflowVersion } from "@cognia/plugin-contract/types/workflow/deployment"
import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { updateBackupDestinationsSettings } from "@/lib/data/destinations/config"
import { installBot } from "@/lib/db/bot-installations"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import {
  createIntegrationAccount,
  createIntegrationSubscription,
  updateIntegrationSubscription,
} from "@/lib/db/integrations"
import { createIssueProject } from "@/lib/db/issue-projects"
import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { GITHUB_DOT_COM } from "@/lib/github/host"
import { __resetBotsForTesting, registerBot } from "@/lib/plugin/registries/bot-registry"
import { listIntegrationAccountUses } from "./account-consumers"
import { GITHUB_INTEGRATION_ID, GITHUB_PLUGIN_ID } from "./github-account"
import * as githubAuth from "./github-auth"

jest.mock("./github-auth", () => ({
  ...jest.requireActual("./github-auth"),
  githubHostForSession: jest.fn(),
}))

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

function subscribe(accountId: string, inboxProjectionId?: string, resourceId?: string) {
  return createIntegrationSubscription(PLUGIN, {
    integrationId: "example",
    accountId,
    eventTypes: ["issue.updated"],
    inboxProjectionId,
    resourceId,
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
    name: `Workflow ${id}`,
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

async function installListener(
  id: string,
  integrationAccountId: string,
  { paused = false, listens = true, config = {} as Record<string, unknown> } = {}
) {
  const definition = {
    id: "triage",
    name: "Triage",
    version: "1.0.0",
    executor: "handler",
    triggers: [
      ...(listens
        ? [{ id: "updated", kind: "event", source: "integration", types: ["issue.updated"] }]
        : []),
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
    config,
    now: 1,
  })
  if (paused) await getDb().botInstallations.update(id, { paused: true })
}

/** What a person would read on the page: which consumers, and for which repositories. */
const usesOf = async (account: IntegrationAccountRow) =>
  (await listIntegrationAccountUses(account)).map(({ kind, id, repositories }) =>
    [kind, id, ...repositories].join(" ")
  )

it("names the owning plugin alone for an account nothing else uses", async () => {
  expect(await usesOf(await account("Alone"))).toEqual([`plugin ${PLUGIN}`])
})

it("lists what works through the account and leaves out what is off or listens elsewhere", async () => {
  const mine = await account("Mine")
  const other = await account("Other")

  await subscribe(mine.id, "updates", "acme/web")
  await subscribe(mine.id, "updates")
  await subscribe(mine.id, undefined, "acme/silent")
  const off = await subscribe(mine.id, "reviews", "acme/off")
  await updateIntegrationSubscription(PLUGIN, off.id, { enabled: false })
  await subscribe(other.id, "updates", "acme/elsewhere")

  await publish("any-account", {})
  await publish("this-account", {
    pluginId: PLUGIN,
    integrationId: "example",
    accountId: mine.id,
    resourceId: "acme/api",
  })
  await publish("other-account", { accountId: other.id })
  await publish("other-plugin", { pluginId: "someone-else" })
  await publish("switched-off", {}, { status: "disabled" })
  await publish("disabled-trigger", {}, { disabled: true })

  await installListener("listens", mine.id, { config: { repository: "acme/web" } })
  await installListener("paused", mine.id, { paused: true })
  await installListener("elsewhere", other.id)

  expect(await usesOf(mine)).toEqual([
    `plugin ${PLUGIN}`,
    "bot listens acme/web",
    "workflow any-account",
    "workflow this-account acme/api",
    "inbox inbox acme/web",
  ])
  expect(
    (await listIntegrationAccountUses(mine)).flatMap(({ name }) => (name ? [name] : []))
  ).toEqual(["Triage", "Workflow any-account", "Workflow this-account"])
})

it("lists a Bot that only works on demand", async () => {
  const mine = await account("Mine")
  await installListener("asked", mine.id, { listens: false })
  expect(await usesOf(mine)).toContain("bot asked")
})

describe("a GitHub account", () => {
  const github = (login: string) =>
    createIntegrationAccount(GITHUB_PLUGIN_ID, {
      integrationId: GITHUB_INTEGRATION_ID,
      providerId: "github-app",
      authSessionId: `app:${login}`,
      remoteAccountId: login,
      label: login,
    })
  const bindRepository = (name: string, repoFullName: string) =>
    createIssueProject({
      projectId: "workspace",
      name,
      resources: [{ kind: "github-repo", repoFullName, addedAt: 1 }],
    })

  beforeEach(() => {
    jest.spyOn(githubAuth, "githubHostForSession").mockResolvedValue(GITHUB_DOT_COM)
  })

  it("lists the plugins a person let use it, not GitHub's own integration", async () => {
    const mine = await github("octo")
    await getDb().serviceConnections.put({
      id: "projection",
      pluginId: GITHUB_PLUGIN_ID,
      providerRef: { kind: "integration", accountId: mine.id },
    } as unknown as ServiceConnection)
    for (const consumerPluginId of [GITHUB_PLUGIN_ID, "radar"])
      await getDb().capabilityGrants.put({
        id: consumerPluginId,
        connectionId: "projection",
        consumerPluginId,
        connectionRevision: 1,
        providerFingerprint: "fingerprint",
        operationPatterns: ["github.getIssue"],
        allowDestructive: false,
        createdAt: "2026-12-30T00:00:00.000Z",
        updatedAt: "2026-12-30T00:00:00.000Z",
      })
    expect(await usesOf(mine)).toEqual(["plugin radar"])
  })

  it("lists synced repositories with the account that reads them", async () => {
    const octo = await github("octo")
    const acme = await github("acme")
    await bindRepository("Docs", "octo/docs")
    await bindRepository("Web", "acme/web")
    expect(await usesOf(octo)).toEqual(["issues issues octo/docs"])
    expect(await usesOf(acme)).toEqual(["issues issues acme/web"])
  })

  it("lists the backup only while it is on and signs in with this account", async () => {
    const octo = await github("octo")
    const acme = await github("acme")
    const save = (enabled: boolean) =>
      updateBackupDestinationsSettings({
        github: {
          enabled,
          repo: "octo/backup",
          credential: { kind: "auth-session", providerId: "github-app", sessionId: "app:octo" },
        },
      })
    await save(true)
    expect(await usesOf(octo)).toEqual(["backup backup octo/backup"])
    expect(await usesOf(acme)).toEqual([])
    await save(false)
    expect(await usesOf(octo)).toEqual([])
  })
})

it("is read again when a consumer changes while it is being watched", async () => {
  const mine = await account("Mine")
  await installListener("listens", mine.id)
  const reads: string[][] = []
  const watch = Dexie.liveQuery(() => usesOf(mine)).subscribe({
    next: (uses) => reads.push(uses.slice(1)),
  })
  const reached = async (wanted: string[]) => {
    const deadline = Date.now() + 5_000
    while (JSON.stringify(reads.at(-1)) !== JSON.stringify(wanted) && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 10))
    expect(reads.at(-1)).toEqual(wanted)
  }
  try {
    await reached(["bot listens"])
    await publish("any-account", {})
    await reached(["bot listens", "workflow any-account"])
    await subscribe(mine.id, "updates")
    await reached(["bot listens", "workflow any-account", "inbox inbox"])
    await getDb().botInstallations.update("listens", { paused: true })
    await reached(["workflow any-account", "inbox inbox"])
  } finally {
    watch.unsubscribe()
  }
})
