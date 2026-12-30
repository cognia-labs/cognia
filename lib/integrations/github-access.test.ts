import { getAuthConnection } from "@/lib/db/auth-connections"
import { putCapabilityGrant } from "@/lib/db/external-services"
import { reprojectIntegrationAccountsForPlugin } from "@/lib/db/integrations"
import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import {
  GithubAccessUnavailable,
  readGithubAccess,
  refreshGithubAccess,
  setGithubAccess,
} from "./github-access"
import { connectGithubToken } from "./github-connection"
import {
  fineGrained,
  githubUser,
  installGithubHost,
  installGithubPlugin,
  scriptedGithub,
  uninstallGithubPlugin,
} from "./github-test-support"

const token = fineGrained("own")
const restoreDb = setupDbTestFixture({ seeded: false })
let host: ReturnType<typeof installGithubHost>
beforeEach(async () => {
  await restoreDb()
  host = installGithubHost()
  installGithubPlugin()
})
afterEach(() => host.dispose())

async function connected() {
  const github = scriptedGithub({ [token]: githubUser(42, "octo") })
  return (await connectGithubToken({ token }, { fetch: github.fetch })).account
}
const grants = () => getDb().capabilityGrants.toArray()

it.each([
  ["read", ["github.getIssue", "github.request.GET"], ["github.createIssue", "github.mergePr"]],
  ["write", ["github.createIssue", "github.request.POST"], ["github.mergePr"]],
  ["full", ["github.mergePr", "github.request.DELETE"], []],
] as const)("%s allows what it says and no more", async (access, allowed, refused) => {
  const account = await connected()
  await setGithubAccess(account, access)
  expect(await readGithubAccess(account)).toBe(access)
  const [grant] = await grants()
  expect(grant).toMatchObject({
    consumerPluginId: "github-delivery",
    accountId: account.id,
    allowDestructive: access === "full",
    connectionRevision: (await getAuthConnection(account.connectionId!))!.revision,
  })
  expect(grant.operationPatterns).toEqual(expect.arrayContaining([...allowed]))
  for (const operation of refused) expect(grant.operationPatterns).not.toContain(operation)
})

it("replaces the earlier decision, also with a narrower one", async () => {
  const account = await connected()
  await setGithubAccess(account, "full")
  await setGithubAccess(account, "read")
  expect(await readGithubAccess(account)).toBe("read")
  expect(await grants()).toHaveLength(1)
})

it("leaves grants alone that somebody gave for single operations", async () => {
  const account = await connected()
  const [own] = await grants()
  await putCapabilityGrant({ ...own, id: "other", operationPatterns: ["github.createIssue"] })
  await setGithubAccess(account, "write")
  expect(await getDb().capabilityGrants.get("other")).toMatchObject({
    operationPatterns: ["github.createIssue"],
  })
})

it("goes on at the same level when an update changes the plugin's operations", async () => {
  const account = await connected()
  await setGithubAccess(account, "write")
  installGithubPlugin({ extraReads: ["getRelease"] })
  await reprojectIntegrationAccountsForPlugin("github-delivery")
  const [stale] = await grants()
  await refreshGithubAccess([account])
  const [grant, ...others] = await grants()
  expect(others).toEqual([])
  expect(grant.providerFingerprint).not.toBe(stale.providerFingerprint)
  expect(grant.operationPatterns).toEqual(
    expect.arrayContaining(["github.getRelease", "github.createIssue", "github.request.POST"])
  )
  expect(grant.operationPatterns).not.toContain("github.mergePr")
  expect(grant.operationPatterns).not.toContain("github.request.DELETE")
})

it("stays away once a person took it back", async () => {
  const account = await connected()
  await getDb().capabilityGrants.clear()
  await refreshGithubAccess([account])
  expect(await readGithubAccess(account)).toBeUndefined()
})

it("writes nothing when nothing changed", async () => {
  const account = await connected()
  const before = await grants()
  await refreshGithubAccess([account])
  expect(await grants()).toEqual(before)
})

it("says so when there is nothing to grant access to", async () => {
  const account = await connected()
  await expect(setGithubAccess({ ...account, connectionId: undefined }, "read")).rejects.toThrow(
    GithubAccessUnavailable
  )
  uninstallGithubPlugin()
  await expect(setGithubAccess(account, "write")).rejects.toThrow(GithubAccessUnavailable)
  expect(await readGithubAccess({ ...account, connectionId: undefined })).toBeUndefined()
})
