/** @jest-environment jsdom */

import type { IntegrationEventEnvelope } from "@cognia/plugin-contract/types/plugin/plugin-integration"
import type { PluginBotDef } from "@cognia/plugin-contract/types/plugin/plugin-bot"
import { installBot } from "@/lib/db/bot-installations"
import { createIntegrationAccount } from "@/lib/db/integrations"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { __resetBotsForTesting, registerBot } from "@/lib/plugin/registries/bot-registry"
import { neededRepositoryEvents } from "./github-event-needs"
import { __resetIntegrationRegistryForTesting, registerIntegrationDefinitions } from "./registry"

const startedBy = jest.fn((_event: IntegrationEventEnvelope): unknown[] => [])
jest.mock("./event-targets", () => ({
  resolveWorkflowTargets: async (event: IntegrationEventEnvelope) => ({
    targets: startedBy(event),
    refused: [],
  }),
}))
const registrations = jest.fn()
jest.mock("@/lib/issues/sync/runtime", () => ({
  reconcileIssueSyncRegistrations: () => registrations(),
}))

const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(async () => {
  await restoreDb()
  __resetBotsForTesting()
  __resetIntegrationRegistryForTesting()
  startedBy.mockReset().mockReturnValue([])
  registrations.mockReset().mockResolvedValue({ mirror: [], imported: [] })
})

const EVENTS = ["issues", "push", "release"]
async function setup(registered = true) {
  if (registered) {
    registerIntegrationDefinitions({
      pluginId: "github-delivery",
      definitions: [
        {
          id: "github",
          label: "GitHub",
          authStrategies: [],
          resourceKinds: ["repository"],
          eventTypes: [
            "issues.opened",
            "issues.closed",
            "issue_comment.created",
            "push.received",
            "release.published",
          ].map((id) => ({ id, label: id, resourceKinds: ["repository"] })),
          actions: [],
        },
      ],
      handlers: {},
    })
  }
  return createIntegrationAccount("github-delivery", {
    integrationId: "github",
    providerId: "github-pat",
    authSessionId: "s",
    remoteAccountId: "octocat",
    label: "octocat",
  })
}
async function installListener(integrationAccountId: string, types: string[]) {
  const definition = {
    id: "triage",
    name: "Triage",
    version: "1.0.0",
    executor: "handler",
    triggers: [{ id: "t", kind: "event", source: "integration", types }],
  } as unknown as PluginBotDef
  registerBot("triage", { id: "acme:triage", definition, handler: jest.fn() }, { pluginId: "acme" })
  await installBot({
    id: `bot-${integrationAccountId}`,
    definitionId: "acme:triage",
    definitionSource: "plugin",
    pinnedVersion: "1.0.0",
    scope: { kind: "account" },
    credentialBindings: { repo: { integrationAccountId } },
    now: 1,
  })
}

it("needs nothing when nothing listens", async () => {
  expect(await neededRepositoryEvents(await setup(), "acme/app", EVENTS)).toEqual(new Set())
})

it("keeps what a published workflow starts on, for this repository", async () => {
  const account = await setup()
  startedBy.mockImplementation((event) =>
    event.eventType === "issues.closed" && event.resource?.id === "acme/app" ? [{}] : []
  )
  expect(await neededRepositoryEvents(account, "acme/app", EVENTS)).toEqual(new Set(["issues"]))
  expect(await neededRepositoryEvents(account, "acme/other", EVENTS)).toEqual(new Set())
  expect(startedBy.mock.calls[0][0]).toMatchObject({
    pluginId: "github-delivery",
    integrationId: "github",
    accountId: account.id,
  })
})

it("keeps what a Bot of this account listens to, and everything while one cannot say", async () => {
  const account = await setup()
  await installListener("another-account", ["release.published"])
  await installListener(account.id, ["push.received"])
  expect(await neededRepositoryEvents(account, "acme/app", EVENTS)).toEqual(new Set(["push"]))
  __resetBotsForTesting()
  expect(await neededRepositoryEvents(account, "acme/app", EVENTS)).toEqual(new Set(EVENTS))
})

it("keeps the issue events of a repository on the board", async () => {
  const account = await setup()
  registrations.mockResolvedValue({ mirror: [{ repoFullName: "Acme/App" }], imported: [] })
  expect(await neededRepositoryEvents(account, "acme/app", EVENTS)).toEqual(new Set(["issues"]))
  expect(await neededRepositoryEvents(account, "acme/other", EVENTS)).toEqual(new Set())
})

it("keeps everything it cannot judge", async () => {
  const account = await setup(false)
  expect(await neededRepositoryEvents(account, "acme/app", EVENTS)).toEqual(new Set(EVENTS))
  await setup().catch(() => undefined)
  expect(await neededRepositoryEvents(account, "acme/app", ["star"])).toEqual(new Set(["star"]))
})
