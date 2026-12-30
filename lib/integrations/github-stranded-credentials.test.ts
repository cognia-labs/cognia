import { createIntegrationAccount } from "@/lib/db/integrations"
import { getDb } from "@/lib/db/schema"
import { saveSettings } from "@/lib/db/settings"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { isTauri, transport } from "@/lib/tauri"
import {
  claimGithubCredential,
  forgetGithubCredentialClaims,
  githubCredentialsInUse,
  publishGithubCredentialClaims,
  readGithubCredentialClaims,
} from "@/lib/credentials/github-credential-claims"
import {
  clearStrandedGithubCredentials,
  listStrandedGithubCredentials,
  StrandedCredentialsUncertain,
} from "./github-stranded-credentials"

let mockActive = "me"
jest.mock("@/lib/accounts/active-account-id", () => ({
  ...jest.requireActual("@/lib/accounts/active-account-id"),
  getActiveAccountId: () => mockActive,
}))
jest.mock("@/lib/tauri", () => ({
  ...jest.requireActual("@/lib/tauri"),
  isTauri: jest.fn(() => true),
  transport: { call: jest.fn() },
}))

const NAMESPACE = "integration-github-credentials"
const restoreDb = setupDbTestFixture({ seeded: false })
let stored: Map<string, string>
const store = {
  load: async (key: string) => stored.get(key) ?? null,
  save: async (key: string, value: string) => void stored.set(key, value),
}
const names = async () => [...stored.keys()]
const person = (id: string) => ({ id, displayName: `Profile ${id}` })
let profiles = [person("me")]
const deps = { names, profiles: async () => profiles }
const token = (accountLabel: string, hostUrl?: string) =>
  JSON.stringify({ token: "ghp_secret", accountLabel, hostUrl })
const account = (providerId: string, authSessionId: string, connectionId?: string) =>
  createIntegrationAccount("github-delivery", {
    integrationId: "github",
    providerId,
    authSessionId,
    remoteAccountId: `${providerId}:${authSessionId}`,
    label: authSessionId,
    connectionId,
  })

beforeEach(async () => {
  await restoreDb()
  mockActive = "me"
  profiles = [person("me")]
  stored = new Map()
  jest.mocked(isTauri).mockReturnValue(true)
  jest.mocked(transport.call).mockImplementation((async (
    name: string,
    params: { input?: { namespace: string; key: string; value?: string }; namespace?: string }
  ) => {
    expect(params.input?.namespace ?? params.namespace).toBe(NAMESPACE)
    if (name === "secret_store_names") return [...stored.keys()].sort()
    const { key, value } = params.input!
    if (name === "secret_store_get") return stored.get(key) ?? null
    if (name === "secret_store_set") stored.set(key, value!)
    if (name === "secret_store_delete") stored.delete(key)
  }) as never)
})

it("lists what no account uses, by the name somebody typed, and never the secret", async () => {
  stored.set("pat:used", token("used"))
  stored.set("pat:left", token("octo", "https://ghe.example.com"))
  stored.set("app:left", JSON.stringify({ accountLabel: "acme", privateKey: "private" }))
  stored.set("app:used", "{}")
  stored.set("pat:broken", "not json")
  // Not account credentials: a sign-in of the Host's own and a staged setup.
  stored.set("oauth:1", "{}")
  stored.set("setup:1", "{}")
  await account("github-pat", "used")
  await account("github-app", "used")
  const found = await listStrandedGithubCredentials({ profiles: deps.profiles })
  expect(found).toEqual({
    credentials: [
      { id: "app:left", kind: "app", label: "acme" },
      { id: "pat:broken", kind: "token" },
      { id: "pat:left", kind: "token", label: "octo", hostUrl: "https://ghe.example.com" },
    ],
    unopenedProfiles: [],
  })
  expect(JSON.stringify(found)).not.toMatch(/ghp_secret|private/)
})

it("counts the backup's credential as used", async () => {
  stored.set("pat:backup", token("octo"))
  await saveSettings({
    backupDestinations: {
      github: {
        enabled: true,
        repo: "octo/backup",
        credential: { kind: "auth-session", providerId: "github-pat", sessionId: "backup" },
      },
    },
  })
  expect(await githubCredentialsInUse()).toEqual(new Set(["pat:backup"]))
  expect((await listStrandedGithubCredentials(deps))?.credentials).toEqual([])
})

it("leaves alone what a profile claims that this build does not list", async () => {
  stored.set("pat:theirs", token("a"))
  stored.set("pat:left", token("b"))
  stored.set("claims:elsewhere", JSON.stringify(["pat:theirs"]))
  expect(await listStrandedGithubCredentials(deps)).toEqual({
    credentials: [{ id: "pat:left", kind: "token", label: "b" }],
    unopenedProfiles: [],
  })
  // Once that profile is deleted, its credentials are leftovers too.
  await forgetGithubCredentialClaims("elsewhere")
  expect((await listStrandedGithubCredentials(deps))?.credentials).toHaveLength(2)
})

it("records what went even when the next one could not be cleared", async () => {
  stored.set("pat:a", token("a"))
  stored.set("pat:b", token("b"))
  const answer = jest.mocked(transport.call).getMockImplementation()!
  jest.mocked(transport.call).mockImplementation((async (...args: [string, never]) => {
    if (args[0] === "secret_store_delete" && !stored.has("pat:a")) throw new Error("locked")
    return answer(...args)
  }) as never)
  await expect(clearStrandedGithubCredentials(["pat:a", "pat:b"], deps)).rejects.toThrow("locked")
  expect([...stored.keys()]).toEqual(["pat:b"])
  expect(await getDb().integrationAudit.toArray()).toMatchObject([
    { kind: "github.credentials.cleared", detail: { count: 1 } },
  ])
})

it("clears only what a person chose and what is still unused", async () => {
  stored.set("pat:a", token("a"))
  stored.set("pat:b", token("b"))
  stored.set("pat:c", token("c"))
  await account("github-pat", "b")
  await expect(clearStrandedGithubCredentials(["pat:a", "pat:b", "claims:me"], deps)).resolves.toBe(
    1
  )
  expect([...stored.keys()]).toEqual(["pat:b", "pat:c"])
  expect(await getDb().integrationAudit.toArray()).toMatchObject([
    { kind: "github.credentials.cleared", detail: { count: 1 } },
  ])
  await expect(clearStrandedGithubCredentials([], deps)).resolves.toBe(0)
  expect(await getDb().integrationAudit.count()).toBe(1)
})

describe("with several local profiles", () => {
  beforeEach(() => {
    profiles = [person("me"), person("other")]
    stored.set("app:theirs", "{}")
    stored.set("pat:left", token("octo"))
  })

  it("clears nothing until each of them was open once", async () => {
    expect(await listStrandedGithubCredentials(deps)).toMatchObject({
      unopenedProfiles: ["Profile other"],
    })
    await expect(clearStrandedGithubCredentials(["app:theirs"], deps)).rejects.toThrow(
      StrandedCredentialsUncertain
    )
    expect(stored.has("app:theirs")).toBe(true)

    mockActive = "other"
    await account("github-app", "theirs")
    await publishGithubCredentialClaims(store)
    await restoreDb()
    mockActive = "me"
    expect(await listStrandedGithubCredentials(deps)).toEqual({
      credentials: [{ id: "pat:left", kind: "token", label: "octo" }],
      unopenedProfiles: [],
    })
  })

  it("knows a credential another profile is about to store", async () => {
    mockActive = "other"
    await account("github-app", "theirs")
    await claimGithubCredential(store, "app:new")
    expect(await readGithubCredentialClaims(store, "other")).toEqual(["app:new", "app:theirs"])
    await claimGithubCredential(store, "app:newer")
    expect(await readGithubCredentialClaims(store, "other")).toHaveLength(3)
  })

  it("does not take a damaged record for an empty one", async () => {
    stored.set("claims:other", "{}")
    await expect(listStrandedGithubCredentials(deps)).rejects.toThrow("cannot be read")
  })
})

it("has no list where the secret store is the profile's own", async () => {
  jest.mocked(isTauri).mockReturnValue(false)
  stored.set("pat:left", token("octo"))
  expect(await listStrandedGithubCredentials(deps)).toBeUndefined()
  await expect(clearStrandedGithubCredentials(["pat:left"], deps)).resolves.toBe(0)
  await claimGithubCredential(store, "app:new")
  await publishGithubCredentialClaims(store)
  expect([...stored.keys()]).toEqual(["pat:left"])
})
