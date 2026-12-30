/** @jest-environment node */
import { createIntegrationAccount, listIntegrationAccounts } from "@/lib/db/integrations"
import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { GITHUB_DOT_COM } from "@/lib/github/host"
import { __resetAuthRegistryForTesting } from "@/lib/plugin/auth/auth-provider-registry"
import { connectGithubAppAccount } from "./connect-github-app"
import { __resetGithubAccountUpgradeForTesting } from "./github-account-upgrade"
import { readGithubAccess } from "./github-access"
import {
  appKey,
  installGithubHost,
  installGithubPlugin,
  scriptedGithubApp,
} from "./github-test-support"

const restoreDb = setupDbTestFixture({ seeded: false })
const github = scriptedGithubApp({ 42: { owner: "acme" }, 43: { owner: "beta" } })
let host: ReturnType<typeof installGithubHost>
beforeEach(async () => {
  await restoreDb()
  __resetAuthRegistryForTesting()
  __resetGithubAccountUpgradeForTesting()
  host = installGithubHost({ fetch: github.fetch })
  installGithubPlugin()
})
afterEach(() => host.dispose())

const connect = (installationId: string) =>
  connectGithubAppAccount(
    {
      pluginId: "github-delivery",
      integrationId: "github",
      appId: 7,
      installationId,
      privateKey: appKey(),
      host: GITHUB_DOT_COM,
      dedicatedAppConfirmed: true,
    },
    { fetch: github.fetch }
  )
const endpoint = (accountId: string) => ({
  id: "route",
  accountId,
  routeId: "route",
  secretHandle: "secret",
  enabled: true,
  publicBaseUrl: "https://hooks.example",
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
})

it("gives a second installation the endpoint its App reports to", async () => {
  const first = await connect("42")
  expect(first).toMatchObject({ outcome: "connected", account: { label: "acme" } })
  await getDb().integrationAccounts.update(first.account.id, {
    ingressEndpoint: endpoint(first.account.id),
  })
  const { account } = await connect("43")
  expect(account.ingressEndpoint).toMatchObject({ routeId: "route", accountId: account.id })
})

it("goes on with the account an earlier version had for the installation", async () => {
  const earlier = await createIntegrationAccount("github-delivery", {
    integrationId: "github",
    providerId: "github-app",
    authSessionId: "lost",
    remoteAccountId: "42",
    label: "Typed",
  })
  const { account, outcome } = await connect("42")
  expect(outcome).toBe("restored")
  expect(account).toMatchObject({ id: earlier.id, label: "acme", dedicatedAppConfirmed: true })
  expect(await listIntegrationAccounts("github-delivery")).toHaveLength(1)
  // It may still do what it could do.
  expect(await readGithubAccess(account)).toBe("full")
})
