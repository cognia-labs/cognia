import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { getDb } from "@/lib/db/schema"
import { saveSettings } from "@/lib/db/settings"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { accountRow } from "@/lib/integrations/github-test-support"
import {
  claimGithubCredential,
  githubCredentialsInUse,
  publishGithubCredentialClaims,
  readGithubCredentialClaims,
} from "./github-credential-claims"

let mockDesktop = true
jest.mock("@/lib/tauri", () => ({
  ...jest.requireActual("@/lib/tauri"),
  isTauri: () => mockDesktop,
}))

const restoreDb = setupDbTestFixture({ seeded: false })
let secrets: Map<string, string>
const store = {
  load: async (key: string) => secrets.get(key) ?? null,
  save: async (key: string, value: string) => void secrets.set(key, value),
}
const mine = () => readGithubCredentialClaims(store, getActiveAccountId())

beforeEach(async () => {
  await restoreDb()
  secrets = new Map()
  mockDesktop = true
  await getDb().integrationAccounts.bulkAdd([
    accountRow("one", { authSessionId: "s1" }),
    accountRow("app", { providerId: "github-app", authSessionId: "s2", remoteAccountId: "2" }),
    accountRow("other", { providerId: "feishu", authSessionId: "s3", remoteAccountId: "3" }),
  ])
})

it("counts the accounts' credentials and the backup's, and no other service's", async () => {
  await saveSettings({
    backupDestinations: {
      github: {
        enabled: true,
        repo: "octo/backup",
        credential: { kind: "auth-session", providerId: "github-pat", sessionId: "s9" },
      },
    },
  } as Parameters<typeof saveSettings>[0])
  expect([...(await githubCredentialsInUse())].sort()).toEqual(["app:s2", "pat:s1", "pat:s9"])
})

it("says what the profile uses, and adds a name before its credential is stored", async () => {
  expect(await mine()).toBeUndefined()
  await publishGithubCredentialClaims(store)
  expect(await mine()).toEqual(["app:s2", "pat:s1"])
  await claimGithubCredential(store, "pat:new")
  expect(await mine()).toEqual(["app:s2", "pat:new", "pat:s1"])
})

it("claims what is in use too when the profile had not said anything yet", async () => {
  await claimGithubCredential(store, "pat:new")
  expect(await mine()).toEqual(["app:s2", "pat:new", "pat:s1"])
})

it("refuses to read a claim it cannot understand as an empty one", async () => {
  secrets.set("claims:broken", JSON.stringify({ names: [] }))
  await expect(readGithubCredentialClaims(store, "broken")).rejects.toThrow("cannot be read")
})

it("writes nothing where the secret store is not shared between profiles", async () => {
  mockDesktop = false
  await publishGithubCredentialClaims(store)
  await claimGithubCredential(store, "pat:new")
  expect(secrets.size).toBe(0)
})
