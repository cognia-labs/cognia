/** @jest-environment node */
import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { proxyFetch } from "@/lib/network/proxy-fetch"
import { isHeadlessHost } from "@/lib/platform/detect"
import { connectGithubAccountFromSecret } from "./github-account-setup"
import {
  classic,
  fineGrained,
  githubUser,
  installGithubHost,
  installGithubPlugin,
  scriptedGithub,
  uninstallGithubPlugin,
} from "./github-test-support"

jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  isHeadlessHost: jest.fn(),
}))
jest.mock("@/lib/network/proxy-fetch", () => ({ proxyFetch: jest.fn() }))
let stored: Map<string, string>
const namespaces: string[] = []
jest.mock("@/lib/credentials/keyring-store", () => ({
  ...jest.requireActual("@/lib/credentials/keyring-store"),
  createKeyringStore: (namespace: string) => {
    namespaces.push(namespace)
    return {
      load: async (key: string) => stored.get(key) ?? null,
      save: async (key: string, value: string) => void stored.set(key, value),
      delete: async (key: string) => void stored.delete(key),
    }
  },
}))

const input = { operationId: "55555555-5555-4555-8555-555555555555", expectedLogin: "MaxQian888" }
const key = `setup:${input.operationId}`
const secret = fineGrained("never-returned")
const restoreDb = setupDbTestFixture({ seeded: false })
let host: ReturnType<typeof installGithubHost>
let github: ReturnType<typeof scriptedGithub>
const stage = (value: unknown) =>
  stored.set(key, typeof value === "string" ? value : JSON.stringify(value))
const receipt = () => JSON.parse(stored.get(key)!)
const accounts = () => getDb().integrationAccounts.toArray()

beforeEach(async () => {
  await restoreDb()
  host = installGithubHost()
  stored = host.stored
  namespaces.length = 0
  installGithubPlugin()
  github = scriptedGithub({ [secret]: githubUser(42, "MaxQian888") })
  jest.mocked(proxyFetch).mockImplementation(github.fetch as never)
  jest.mocked(isHeadlessHost).mockReturnValue(true)
  stage({ token: secret, accountLabel: "MaxQian888" })
})
afterEach(() => host.dispose())

it("connects the person behind the staged token and keeps only a receipt", async () => {
  const result = await connectGithubAccountFromSecret(input)
  const [account] = await accounts()
  expect(result).toEqual({ accountId: account.id, login: "MaxQian888", health: "healthy" })
  expect(account).toMatchObject({ remoteAccountId: "42", connectionId: expect.any(String) })
  expect(receipt()).toEqual({ accountLabel: "MaxQian888", accountId: account.id })
  expect(new Set(namespaces)).toEqual(new Set(["integration-github-credentials"]))
  // Nobody was asked whose repositories the token covers, so it does not claim to know.
  const [connection] = await getDb().authConnections.toArray()
  expect(connection.keys).toMatchObject([{ reach: { kind: "unknown" }, status: "valid" }])
  expect(JSON.stringify([result, account, connection])).not.toContain(secret)
})

it("takes the owner the operator named", async () => {
  stage({ token: secret, accountLabel: "MaxQian888", owner: "acme" })
  await connectGithubAccountFromSecret(input)
  const [connection] = await getDb().authConnections.toArray()
  expect(connection.keys).toMatchObject([{ reach: { kind: "owner", owner: "acme" } }])
})

it("answers repeated and concurrent calls from one check", async () => {
  const results = await Promise.all([
    connectGithubAccountFromSecret(input),
    connectGithubAccountFromSecret(input),
  ])
  results.push(await connectGithubAccountFromSecret(input))
  expect(new Set(results.map((result) => result.accountId)).size).toBe(1)
  expect(await accounts()).toHaveLength(1)
  expect(github.requests).toHaveLength(1)
})

it("finishes after a crash between the connection and its receipt", async () => {
  const first = await connectGithubAccountFromSecret(input)
  stage({ token: secret, accountLabel: "MaxQian888" })
  await expect(connectGithubAccountFromSecret(input)).resolves.toEqual(first)
  expect(await accounts()).toHaveLength(1)
})

it("drops a token GitHub refused, so that nobody submits it again and again", async () => {
  github.users = {}
  await expect(connectGithubAccountFromSecret(input)).rejects.toThrow("setup failed")
  expect(stored.has(key)).toBe(false)
  await expect(connectGithubAccountFromSecret(input)).rejects.toThrow("setup failed")
  expect(github.requests).toHaveLength(1)
  expect(await accounts()).toEqual([])
})

it("keeps the token while GitHub cannot be reached, and says nothing about it", async () => {
  github.users[secret] = { offline: true }
  const failure = await connectGithubAccountFromSecret(input).catch((error: Error) => error)
  expect(String(failure)).toContain("setup failed")
  expect(String(failure)).not.toContain(secret)
  expect(receipt()).toMatchObject({ token: secret })
  github.users[secret] = githubUser(42, "MaxQian888")
  await expect(connectGithubAccountFromSecret(input)).resolves.toMatchObject({ health: "healthy" })
})

it("stores nothing for a token of somebody else", async () => {
  github.users[secret] = githubUser(7, "another")
  await expect(connectGithubAccountFromSecret(input)).rejects.toThrow("setup failed")
  expect(await accounts()).toEqual([])
  expect(await getDb().authConnections.toArray()).toEqual([])
})

it("denies browser execution and caller-controlled secrets, providers or namespaces", async () => {
  jest.mocked(isHeadlessHost).mockReturnValue(false)
  await expect(connectGithubAccountFromSecret(input)).rejects.toThrow("owning Headless")
  jest.mocked(isHeadlessHost).mockReturnValue(true)
  for (const extra of [
    { token: secret },
    { namespace: "other" },
    { providerId: "other" },
    { operationId: "../pat:session" },
  ])
    await expect(connectGithubAccountFromSecret({ ...input, ...extra })).rejects.toThrow()
  expect(namespaces).toEqual([])
  expect(github.requests).toEqual([])
})

it("needs the GitHub integration to be running", async () => {
  uninstallGithubPlugin()
  await expect(connectGithubAccountFromSecret(input)).rejects.toThrow("setup failed")
  expect(github.requests).toEqual([])
})

it.each([
  "invalid-json",
  { accountLabel: "another", token: classic("t") },
  { accountLabel: "MaxQian888" },
])("rejects staging %j without asking GitHub", async (staged) => {
  stage(staged)
  await expect(connectGithubAccountFromSecret(input)).rejects.toThrow("setup failed")
  expect(github.requests).toEqual([])
})

it("never recreates a removed account from its receipt, also one of an earlier version", async () => {
  stage({ accountLabel: "MaxQian888", authSessionId: "session", accountId: "removed" })
  await expect(connectGithubAccountFromSecret(input)).rejects.toThrow("setup failed")
  expect(await accounts()).toEqual([])
})
