const entries = new Set<string>()
let failing: string | null = null
jest.mock("./index", () => ({
  clearSecret: async (ref: { namespace: string; key: string }, options?: { strict?: boolean }) => {
    if (failing && ref.key.startsWith(failing)) {
      if (options?.strict) throw new Error("keyring locked")
      return
    }
    entries.delete(`${ref.namespace}/${ref.key}`)
  },
}))

import { forgetSyncSecretsForDatabases, syncSecretRef, type SyncSecret } from "./sync-secrets"

const ALL: SyncSecret[] = ["server-password", "sync-passphrase", "subscription-passphrase"]
const entry = (secret: SyncSecret, database: string) => {
  const ref = syncSecretRef(secret, database)
  return `${ref.namespace}/${ref.key}`
}

beforeEach(() => {
  entries.clear()
  failing = null
  for (const secret of ALL) for (const database of ["a", "b"]) entries.add(entry(secret, database))
})

it("names a different entry for every secret and database", () => {
  expect(entries.size).toBe(6)
})

it("removes every secret of the named databases and no other", async () => {
  expect(await forgetSyncSecretsForDatabases(["a", "a"])).toEqual({ failed: [] })
  expect([...entries]).toEqual(ALL.map((secret) => entry(secret, "b")))
})

it("keeps the secrets that are in use", async () => {
  await forgetSyncSecretsForDatabases(["a"], ["server-password"])
  expect([...entries].filter((name) => name.endsWith(":a"))).toEqual([
    entry("server-password", "a"),
  ])
})

it("reports a database once and still removes what it can", async () => {
  failing = "sync-passphrase"
  expect(await forgetSyncSecretsForDatabases(["a"])).toEqual({ failed: ["a"] })
  expect([...entries].filter((name) => name.endsWith(":a"))).toEqual([
    entry("sync-passphrase", "a"),
  ])
})
