/** @jest-environment jsdom */

import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import {
  createIntegrationAccount,
  createIntegrationSubscription,
  getIntegrationAccount,
  listIntegrationSubscriptions,
  updateIntegrationAccount,
  updateIntegrationSubscription,
} from "@/lib/db/integrations"
import type { IntegrationEventEnvelope } from "@cognia/plugin-contract/types/plugin/plugin-integration"
import { forgetGithubInstallation } from "./github-app-tokens"
import { reconcileGithubLifecycle } from "./github-lifecycle"
import { subscriptionBlock } from "./subscription-state"

jest.mock("./github-app-tokens", () => ({
  ...jest.requireActual("./github-app-tokens"),
  forgetGithubInstallation: jest.fn(),
}))

describe("reconcileGithubLifecycle", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })
  beforeEach(restoreDb)

  async function fixture() {
    const account = await createIntegrationAccount("github-delivery", {
      integrationId: "github",
      providerId: "github-app",
      authSessionId: "session-1",
      remoteAccountId: "42",
      label: "GitHub installation",
    })
    await createIntegrationSubscription("github-delivery", {
      integrationId: "github",
      accountId: account.id,
      resourceKind: "repository",
      resourceId: "cognia/private",
      eventTypes: ["issues.opened"],
    })
    return account
  }

  function event(
    accountId: string,
    eventType: string,
    payload: Record<string, unknown> = {}
  ): IntegrationEventEnvelope {
    return {
      schemaVersion: 1,
      id: `delivery:${eventType}`,
      pluginId: "github-delivery",
      integrationId: "github",
      accountId,
      deliveryId: "delivery",
      eventType,
      occurredAt: "2026-08-09T00:00:00.000Z",
      receivedAt: "2026-08-09T00:00:01.000Z",
      payload,
    }
  }

  const removed = {
    repository_selection: "selected",
    repositories_removed: [{ full_name: "Cognia/Private" }],
  }
  const added = {
    repository_selection: "selected",
    repositories_added: [{ full_name: "cognia/private" }],
  }
  const facts = async (accountId: string) => {
    const account = await getIntegrationAccount("github-delivery", accountId)
    const [subscription] = await listIntegrationSubscriptions("github-delivery", accountId)
    return {
      health: account?.health,
      enabled: subscription.enabled,
      block: subscriptionBlock(subscription, account),
    }
  }
  const apply = async (
    accountId: string,
    ...events: Array<[type: string, payload?: Record<string, unknown>]>
  ) => {
    for (const [type, payload] of events) {
      await reconcileGithubLifecycle(event(accountId, type, payload))
    }
  }

  it("stops a suspended installation's subscriptions and starts them again", async () => {
    const { id } = await fixture()
    await apply(id, ["installation.suspend"])
    expect(await facts(id)).toEqual({
      health: "degraded",
      enabled: true,
      block: "installationSuspended",
    })
    expect(await getIntegrationAccount("github-delivery", id)).toMatchObject({
      status: { code: "installation_suspended", recoveryAction: "reconnect" },
    })
    await apply(id, ["installation.unsuspend"])
    expect(await facts(id)).toEqual({ health: "healthy", enabled: true, block: undefined })
  })

  it("stops only subscriptions of a removed repository, whatever its spelling", async () => {
    const { id } = await fixture()
    await createIntegrationSubscription("github-delivery", {
      integrationId: "github",
      accountId: id,
      resourceKind: "repository",
      resourceId: "cognia/public",
      eventTypes: ["issues.opened"],
    })
    await apply(id, ["installation_repositories.removed", removed])
    const blocked = (await listIntegrationSubscriptions("github-delivery", id)).map((row) => [
      row.resourceId,
      subscriptionBlock(row, undefined),
    ])
    expect(Object.fromEntries(blocked)).toEqual({
      "cognia/private": "repositoryRemoved",
      "cognia/public": undefined,
    })
  })

  it("does not let a replayed removal undo the later return of a repository", async () => {
    const { id } = await fixture()
    const at = (
      type: string,
      payload: Record<string, unknown>,
      receivedAt: string,
      updated_at?: number
    ) => ({
      ...event(id, type, { ...payload, installation: { updated_at } }),
      receivedAt,
    })
    const removal = at("installation_repositories.removed", removed, "2026-08-09T00:00:01.000Z")
    await reconcileGithubLifecycle(removal)
    await reconcileGithubLifecycle(
      at("installation_repositories.added", added, "2026-08-09T00:00:05.000Z", 20)
    )
    await reconcileGithubLifecycle(removal)
    expect(await facts(id)).toMatchObject({ block: undefined })
    // Repeated by GitHub after an outage: it arrives last and is still the older one.
    await reconcileGithubLifecycle(
      at("installation_repositories.removed", removed, "2026-08-10T00:00:00.000Z", 10)
    )
    expect(await facts(id)).toMatchObject({ block: undefined })
    await reconcileGithubLifecycle(
      at("installation_repositories.removed", removed, "2026-08-11T00:00:00.000Z", 30)
    )
    expect(await facts(id)).toMatchObject({ block: "repositoryRemoved" })
  })

  it("does not let a replayed suspension undo the later release", async () => {
    const { id } = await fixture()
    const suspend = event(id, "installation.suspend")
    await reconcileGithubLifecycle(suspend)
    await reconcileGithubLifecycle({
      ...event(id, "installation.unsuspend"),
      receivedAt: "2026-08-09T00:00:05.000Z",
    })
    await reconcileGithubLifecycle(suspend)
    expect(await facts(id)).toMatchObject({ health: "healthy", block: undefined })
  })

  it("leaves a subscription a person switched off that way when its repository comes back", async () => {
    const { id } = await fixture()
    const [subscription] = await listIntegrationSubscriptions("github-delivery", id)
    await updateIntegrationSubscription("github-delivery", subscription.id, { enabled: false })
    await apply(
      id,
      ["installation_repositories.removed", removed],
      ["installation_repositories.added", added]
    )
    expect(await facts(id)).toMatchObject({ enabled: false, block: "paused" })
    await updateIntegrationSubscription("github-delivery", subscription.id, { enabled: true })
    expect(await facts(id)).toMatchObject({ enabled: true, block: undefined })
  })

  it("does not start a suspended installation's subscription because its repository came back", async () => {
    const { id } = await fixture()
    await apply(
      id,
      ["installation.suspend"],
      ["installation_repositories.removed", removed],
      ["installation_repositories.added", added]
    )
    expect(await facts(id)).toMatchObject({ health: "degraded", block: "installationSuspended" })
  })

  it("does not reach a removed repository because the installation works again", async () => {
    const { id } = await fixture()
    await apply(
      id,
      ["installation_repositories.removed", removed],
      ["installation.suspend"],
      ["installation.suspend"],
      ["installation.unsuspend"]
    )
    expect(await facts(id)).toMatchObject({ health: "healthy", block: "repositoryRemoved" })
    await apply(id, [
      "installation_repositories.added",
      { repository_selection: "all", repositories_added: [] },
    ])
    expect(await facts(id)).toMatchObject({ block: undefined })
  })

  it("never brings a removed installation back", async () => {
    const { id } = await fixture()
    await apply(
      id,
      ["installation.deleted"],
      ["installation.suspend"],
      ["installation.unsuspend"],
      ["installation.new_permissions_accepted"]
    )
    expect(await facts(id)).toMatchObject({ health: "revoked", block: "installationRevoked" })
  })

  it("accepts permissions without ending a suspension, and says which are still missing", async () => {
    const { id } = await fixture()
    await updateIntegrationAccount("github-delivery", id, {
      health: "degraded",
      status: {
        health: "degraded",
        code: "permissions_missing",
        checkedAt: "2026-08-09T00:00:00.000Z",
        requiredPermissions: ["checks:read", "issues:write"],
        grantedPermissions: [],
      },
    })
    const granted = (permissions: Record<string, string>) => ({ installation: { permissions } })
    await apply(
      id,
      ["installation.suspend"],
      ["installation.new_permissions_accepted", granted({ issues: "write" })]
    )
    expect(await facts(id)).toMatchObject({ block: "installationSuspended" })
    await apply(id, ["installation.unsuspend"])
    expect(await getIntegrationAccount("github-delivery", id)).toMatchObject({
      health: "degraded",
      status: { code: "permissions_missing", message: "Missing permissions: checks:read" },
    })
    await apply(id, [
      "installation.new_permissions_accepted",
      granted({ issues: "write", checks: "read" }),
    ])
    const account = await getIntegrationAccount("github-delivery", id)
    expect(account).toMatchObject({ health: "healthy" })
    expect(account?.status?.code).toBeUndefined()
  })

  it("does not make up for a key GitHub refused", async () => {
    const { id } = await fixture()
    const refused = {
      health: "revoked" as const,
      code: "token-refused",
      checkedAt: "2026-08-09T00:00:00.000Z",
      recoveryAction: "reconnect" as const,
    }
    await updateIntegrationAccount("github-delivery", id, { health: "revoked", status: refused })
    await apply(
      id,
      [
        "installation.new_permissions_accepted",
        { installation: { permissions: { issues: "write" } } },
      ],
      ["installation.unsuspend"]
    )
    expect(await getIntegrationAccount("github-delivery", id)).toMatchObject({
      health: "revoked",
      status: { ...refused, grantedPermissions: ["issues:write"] },
    })
  })

  it("counts a permission above the one it needs", async () => {
    const account = await fixture()
    await updateIntegrationAccount("github-delivery", account.id, {
      status: {
        health: "healthy",
        checkedAt: "2026-08-09T00:00:00.000Z",
        requiredPermissions: ["contents:read", "issues:write"],
      },
    })
    await reconcileGithubLifecycle(
      event(account.id, "installation.new_permissions_accepted", {
        installation: { permissions: { contents: "write", issues: "write" } },
      })
    )
    expect(await getIntegrationAccount("github-delivery", account.id)).toMatchObject({
      health: "healthy",
    })
  })

  it("drops the tokens at hand when the installation changed, and only then", async () => {
    const { id } = await fixture()
    await getDb().integrationAccounts.update(id, { connectionId: "c1" })
    jest.mocked(forgetGithubInstallation).mockClear()
    await reconcileGithubLifecycle(event(id, "issues.opened"))
    expect(forgetGithubInstallation).not.toHaveBeenCalled()
    for (const [type, payload] of [
      ["installation.suspend", {}],
      ["installation_repositories.added", added],
    ] as const)
      await reconcileGithubLifecycle(event(id, type, payload))
    expect(jest.mocked(forgetGithubInstallation).mock.calls).toEqual([["c1"], ["c1"]])
  })

  it("keeps the installation when a user only revokes their sign-in through the App", async () => {
    const { id } = await fixture()
    await apply(id, ["github_app_authorization.revoked"])
    expect(await facts(id)).toMatchObject({ health: "unknown", block: undefined })
  })
})
