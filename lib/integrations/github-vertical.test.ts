/** @jest-environment jsdom */

import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import { createIntegrationSubscription } from "@/lib/db/integrations"
import { __resetAuthRegistryForTesting } from "@/lib/plugin/auth/auth-provider-registry"
import { registerExternalServicesForPlugin } from "@/lib/plugin/bridge/external-services-bridge"
import { setGithubAccess } from "./github-access"
import { connectGithubAppAccount } from "./connect-github-app"
import { appKey, installGithubHost, scriptedGithubApp } from "./github-test-support"
import { __resetIntegrationRegistryForTesting, registerIntegrationDefinitions } from "./registry"
import { publishIntegrationEvent } from "./events"
import { approveIntegrationActionJob, executeIntegrationAction } from "./action-runner"
import { LOCAL_PERSON_RUN, startToolExecutionRun } from "@/lib/execution/acting-authority"
import { PersonalSinkWithheldError } from "@/lib/execution/personal-sink"
import { GITHUB_DOT_COM } from "@/lib/github/host"
import {
  builtinArtifactManifest,
  loadBuiltinArtifactExports,
} from "@/lib/plugin/core/builtin-artifact-fixture"
import type {
  IntegrationEventEnvelope,
  PluginIntegrationDef,
} from "@cognia/plugin-contract/types/plugin/plugin-integration"
import type { RegisterIntegrationDefinitionsInput } from "./registry"

/** GitHub Delivery's entry exports, from the built-in chunk the app ships. */
interface GithubDeliveryExports {
  manifest: { id: string }
  githubIntegration: PluginIntegrationDef
  /** GitHub Delivery normalizes one webhook into exactly one envelope, synchronously. */
  normalizeGithub: (
    ...args: Parameters<NonNullable<RegisterIntegrationDefinitionsInput["normalizers"]>[string]>
  ) => IntegrationEventEnvelope
  listGithubResources: NonNullable<RegisterIntegrationDefinitionsInput["resourceProviders"]>[string]
  checkGithubHealth: NonNullable<
    RegisterIntegrationDefinitionsInput["accountStatusProviders"]
  >[string]
  [handler: string]: unknown
}

let github: GithubDeliveryExports
beforeAll(async () => {
  github = (await loadBuiltinArtifactExports("github-delivery")) as GithubDeliveryExports
})

jest.mock("@/lib/workflow/runtime/trigger-subscriptions", () => ({
  ensureTriggerSubscriptions: async () => undefined,
  explainTriggerMatches: () => [],
}))
jest.mock("@/lib/workflow/runtime/trigger-bridge", () => ({
  dispatchTrigger: jest.fn(),
}))

describe("GitHub Marketplace vertical", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })
  beforeEach(async () => {
    await restoreDb()
    __resetAuthRegistryForTesting()
    __resetIntegrationRegistryForTesting()
  })

  it("connects an App, receives an Inbox event, and writes back after approval", async () => {
    const cognia = scriptedGithubApp({
      42: { owner: "cognia", permissions: { contents: "write", issues: "write" } },
    })
    cognia.answer = () => ({
      status: 201,
      body: { id: 9001 },
      headers: { "x-github-request-id": "request-1" },
    })
    const fetch = cognia.fetch as typeof globalThis.fetch
    const originalFetch = global.fetch
    global.fetch = fetch
    const host = installGithubHost({ fetch })
    const handlerNames = github.githubIntegration.actions.map((action) => action.handler)
    registerIntegrationDefinitions({
      pluginId: github.manifest.id,
      definitions: [github.githubIntegration],
      handlers: Object.fromEntries(
        github.githubIntegration.actions.map((action) => [
          `github:${action.id}`,
          github[action.handler as keyof typeof github],
        ])
      ) as never,
      normalizers: { github: github.normalizeGithub },
      resourceProviders: { github: github.listGithubResources },
      accountStatusProviders: { github: github.checkGithubHealth },
    })
    registerExternalServicesForPlugin(
      github.manifest.id,
      builtinArtifactManifest(github.manifest.id)
    )
    expect(new Set(handlerNames).size).toBe(handlerNames.length)
    for (const handler of handlerNames) {
      expect(typeof github[handler as keyof typeof github]).toBe("function")
    }

    try {
      const { account } = await connectGithubAppAccount(
        {
          pluginId: "github-delivery",
          integrationId: "github",
          appId: 7,
          installationId: "42",
          privateKey: appKey(),
          host: GITHUB_DOT_COM,
        },
        { fetch }
      )
      cognia.appRequests.length = 0
      await createIntegrationSubscription("github-delivery", {
        integrationId: "github",
        accountId: account.id,
        resourceKind: "repository",
        resourceId: "cognia/app",
        eventTypes: ["issues.opened"],
        inboxProjectionId: "issue-thread",
      })
      const normalized = github.normalizeGithub(
        {
          routeId: "route-1",
          deliveryId: "delivery-1",
          eventType: "issues",
          headers: {},
          receivedAt: "2026-08-09T01:00:00.000Z",
          body: JSON.stringify({
            action: "opened",
            repository: { full_name: "cognia/app" },
            issue: { number: 7, title: "Fix setup", body: null },
          }),
        },
        { pluginId: "github-delivery", integrationId: "github", accountId: account.id }
      )
      await expect(publishIntegrationEvent("github-delivery", normalized)).resolves.toMatchObject({
        inserted: true,
        inbox: { admitted: 1 },
      })

      const comment = {
        integrationId: "github",
        accountId: account.id,
        actionId: "commentIssue",
        input: { repoFullName: "cognia/app", issueNumber: 7, body: "Working on it" },
        idempotencyKey: "delivery-1:comment",
      }
      // Code that runs outside any execution has nobody's authority to write.
      await expect(executeIntegrationAction("github-delivery", comment)).rejects.toBeInstanceOf(
        PersonalSinkWithheldError
      )
      expect(await getDb().integrationActionJobs.count()).toBe(0)

      const run = await startToolExecutionRun("chat", { localAuthorization: LOCAL_PERSON_RUN })
      const ask = () =>
        executeIntegrationAction("github-delivery", comment, {
          kind: "tool-call",
          sessionId: "chat",
          executionRunId: run.id,
        })
      // Nor may a new account write before a person said so.
      await expect(ask()).rejects.toThrow()
      expect([...cognia.appRequests, ...cognia.requests]).toEqual([])
      await setGithubAccess(account, "write")

      const awaiting = await ask()
      expect(awaiting.status).toBe("awaiting_approval")
      const completed = await approveIntegrationActionJob(awaiting.id)
      if (completed.status !== "succeeded") throw new Error(completed.error)
      expect(completed).toMatchObject({
        status: "succeeded",
        output: { id: 9001 },
      })
      // One comment, with a token for this repository that can do nothing else.
      expect(cognia.requests).toEqual([
        expect.objectContaining({
          url: "https://api.github.com/repos/cognia/app/issues/7/comments",
          method: "POST",
        }),
      ])
      expect(cognia.issued).toEqual([
        expect.objectContaining({
          token: cognia.requests[0].token,
          installationId: "42",
          repositories: ["app"],
          permissions: expect.objectContaining({ issues: "write" }),
        }),
      ])
      expect(cognia.issued[0].permissions).not.toHaveProperty("contents")
      const rows = [
        await getDb().integrationAccounts.toArray(),
        await getDb().authConnections.toArray(),
      ]
      expect(JSON.stringify(rows)).not.toContain("PRIVATE KEY")
    } finally {
      global.fetch = originalFetch
      host.dispose()
    }
  })
})
