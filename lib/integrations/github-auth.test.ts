/** @jest-environment jsdom */

import { createIntegrationAccount } from "@/lib/db/integrations"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { GITHUB_DOT_COM, parseGithubHost } from "@/lib/github/host"
import {
  __resetAuthRegistryForTesting,
  getProvider,
  getSession,
} from "@/lib/plugin/auth/auth-provider-registry"
import {
  configuredGithubHosts,
  githubHostForSession,
  loadStoredGithubApp,
  loadStoredGithubToken,
} from "./github-auth"
import {
  connectScriptedApp,
  installGithubHost,
  installGithubPlugin,
  scriptedGithubApp,
} from "./github-test-support"

const restoreDb = setupDbTestFixture({ seeded: false })
let host: ReturnType<typeof installGithubHost>
beforeEach(async () => {
  await restoreDb()
  __resetAuthRegistryForTesting()
  host = installGithubHost()
  installGithubPlugin()
})
afterEach(() => host.dispose())

const ENTERPRISE = "https://ghe.example.com"
const earlier = (providerId: string, authSessionId: string) =>
  createIntegrationAccount("github-delivery", {
    integrationId: "github",
    providerId,
    authSessionId,
    remoteAccountId: authSessionId,
    label: authSessionId,
  })

describe("credentials of an earlier version", () => {
  beforeEach(() => {
    host.stored.set("pat:old", JSON.stringify({ token: "ghp_old", accountLabel: "Typed" }))
    host.stored.set("pat:work", JSON.stringify({ token: "t", hostUrl: ENTERPRISE }))
    host.stored.set(
      "app:app",
      JSON.stringify({
        appId: 7,
        installationId: 42,
        privateKey: "KEY",
        hostUrl: ENTERPRISE,
        identity: { slug: "bot", login: "bot[bot]", id: 9, resolvedAt: 5 },
      })
    )
  })

  it("are read for the move to a connection, with the deployment they belong to", async () => {
    await expect(loadStoredGithubToken("old")).resolves.toEqual({
      token: "ghp_old",
      host: GITHUB_DOT_COM,
    })
    await expect(loadStoredGithubToken("work")).resolves.toMatchObject({
      host: { id: "ghe.example.com" },
    })
    await expect(loadStoredGithubApp("app")).resolves.toMatchObject({
      appId: 7,
      installationId: "42",
      privateKey: "KEY",
      host: { id: "ghe.example.com" },
      actor: { login: "bot[bot]", id: "9", resolvedAt: 5 },
    })
    await expect(loadStoredGithubToken("gone")).resolves.toBeUndefined()
    await expect(loadStoredGithubApp("gone")).resolves.toBeUndefined()
    host.dispose()
    await expect(loadStoredGithubApp("app")).rejects.toThrow("not ready")
  })

  it("say where their account lives, and one that cannot be read says nothing", async () => {
    await expect(githubHostForSession("old")).resolves.toBe(GITHUB_DOT_COM)
    await expect(githubHostForSession("app")).resolves.toMatchObject({ id: "ghe.example.com" })
    await expect(githubHostForSession("gone")).resolves.toBeUndefined()
  })

  it("are deleted with an account that never moved", async () => {
    await getProvider("github-pat")!.removeSession("old")
    await getProvider("github-app")!.removeSession("app")
    expect([...host.stored.keys()]).toEqual(["pat:work"])
  })
})

it.each(["github-pat", "github-app", "github-oauth"])(
  "gives %s no way to sign in besides the Integrations page",
  async (id) => {
    const provider = getProvider(id)!
    expect(provider.resolveRequestCredential).toBeUndefined()
    await expect(provider.getSessions(undefined, { silent: true })).resolves.toEqual([])
    await expect(
      getSession(id, [], { createIfNone: true, configuration: { token: "t", privateKey: "k" } })
    ).rejects.toThrow("Integrations page")
  }
)

it("knows a deployment from its connections and from accounts still to be moved", async () => {
  await expect(configuredGithubHosts()).resolves.toEqual([GITHUB_DOT_COM])
  const github = scriptedGithubApp({ 42: { owner: "acme" } })
  const account = await connectScriptedApp(github, { host: parseGithubHost(ENTERPRISE)! })
  await expect(githubHostForSession(account.authSessionId)).resolves.toMatchObject({
    apiBaseUrl: `${ENTERPRISE}/api/v3`,
  })
  host.stored.set("pat:other", JSON.stringify({ token: "t", hostUrl: "https://git.other.com" }))
  await earlier("github-pat", "other")
  await earlier("github-pat", "unreadable")
  expect((await configuredGithubHosts()).map(({ id }) => id)).toEqual([
    "github.com",
    "ghe.example.com",
    "git.other.com",
  ])
})
