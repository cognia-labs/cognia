/** @jest-environment jsdom */

import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import {
  createIntegrationAccount,
  getIntegrationAccount,
  updateIntegrationAccount,
} from "@/lib/db/integrations"
import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import {
  accountsOfGithubApp,
  githubDeliveryAccount,
  joinGithubAppEndpoint,
} from "./github-app-endpoint"

jest.mock("./github-auth", () => ({
  githubAppKey: async (session: string) => (session === "gone" ? undefined : session.split("/")[0]),
}))

const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(restoreDb)

const add = async (authSessionId: string, remoteAccountId: string, providerId = "github-app") =>
  (await createIntegrationAccount("github-delivery", {
    integrationId: "github",
    providerId,
    authSessionId,
    remoteAccountId,
    label: remoteAccountId,
  })) as IntegrationAccountRow
const withEndpoint = (account: IntegrationAccountRow, routeId: string, updatedAt: string) =>
  updateIntegrationAccount(account.pluginId, account.id, {
    ingressEndpoint: {
      id: routeId,
      accountId: account.id,
      routeId,
      secretHandle: `secret-${routeId}`,
      enabled: true,
      publicBaseUrl: "https://hooks.example",
      createdAt: updatedAt,
      updatedAt,
    },
  })

describe("accounts of one GitHub App", () => {
  it("are its installations, not another App's and not tokens", async () => {
    const first = await add("app-1/a", "42")
    const second = await add("app-1/b", "43")
    await add("app-2/c", "44")
    await add("app-1/pat", "octocat", "github-pat")
    const ids = (await accountsOfGithubApp(first)).map((account) => account.id)
    expect(ids.sort()).toEqual([first.id, second.id].sort())
    const orphan = await add("gone", "45")
    expect(await accountsOfGithubApp(orphan)).toEqual([orphan])
  })

  it("share the endpoint the App was last set up with", async () => {
    await withEndpoint(await add("app-1/a", "42"), "older", "2026-01-01T00:00:00.000Z")
    const newer = await add("app-1/b", "43")
    await withEndpoint(newer, "newer", "2026-02-01T00:00:00.000Z")
    await getDb().integrationAccounts.update(newer.id, { githubWebhookUrl: "https://at.github" })
    await withEndpoint(await add("app-2/c", "44"), "foreign", "2026-03-01T00:00:00.000Z")
    const added = await add("app-1/d", "45")
    const joined = await joinGithubAppEndpoint(added)
    expect(joined).toEqual(await getIntegrationAccount("github-delivery", added.id))
    expect(joined.ingressEndpoint).toMatchObject({
      accountId: added.id,
      routeId: "newer",
      secretHandle: "secret-newer",
      publicBaseUrl: "https://hooks.example",
    })
    expect(joined.githubWebhookUrl).toBe("https://at.github")
  })

  it("have none to share for the first account, nor for a token", async () => {
    const first = await add("app-1/a", "42")
    expect((await joinGithubAppEndpoint(first)).ingressEndpoint).toBeUndefined()
    await withEndpoint(first, "route", "2026-01-01T00:00:00.000Z")
    const token = await add("app-1/pat", "octocat", "github-pat")
    expect((await joinGithubAppEndpoint(token)).ingressEndpoint).toBeUndefined()
  })
})

describe("githubDeliveryAccount", () => {
  const account = (remoteAccountId: string, providerId = "github-app") =>
    ({ id: remoteAccountId, remoteAccountId, providerId }) as IntegrationAccountRow
  const sharing = [account("42"), account("43")]
  const about = (id: unknown) => ({ body: JSON.stringify({ installation: { id } }) })

  it("is the account of the installation the event names", () => {
    expect(githubDeliveryAccount(about(43), sharing)).toBe(sharing[1])
    expect(githubDeliveryAccount(about("42"), sharing)).toBe(sharing[0])
  })

  it("is nobody's when no account here stands for the installation", () => {
    expect(githubDeliveryAccount(about(1234), [account("42")])).toEqual({
      unclaimedInstallation: "1234",
    })
  })

  it("is left open when nothing names an installation or the endpoint is a token's", () => {
    expect(githubDeliveryAccount({ body: "{}" }, sharing)).toBeUndefined()
    expect(githubDeliveryAccount({ body: "not json" }, sharing)).toBeUndefined()
    expect(githubDeliveryAccount({ body: "null" }, sharing)).toBeUndefined()
    expect(githubDeliveryAccount(about(43), [account("octocat", "github-pat")])).toBeUndefined()
  })
})
