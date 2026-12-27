const mockNative = { save: jest.fn(), load: jest.fn(), delete: jest.fn() }
const mockLocal = jest.fn((..._args: unknown[]) => mockNative)
const mockRouted = jest.fn((..._args: unknown[]) => mockNative)
const mockWeb = { save: jest.fn(), load: jest.fn(), delete: jest.fn() }
const mockWebStore = jest.fn((..._args: unknown[]) => mockWeb)
const mockPurge = jest.fn(async (..._args: unknown[]) => 2)
let mockPlatform: "tauri" | "headless" | "phone" | "web" = "tauri"

jest.mock("@/lib/credentials/keyring-store", () => ({
  createKeyringStore: (...args: unknown[]) => mockRouted(...args),
  createLocalKeyringStore: (...args: unknown[]) => mockLocal(...args),
}))
jest.mock("@/lib/settings/web-provider-secret-store", () => ({
  createWebProviderSecretStore: (...args: unknown[]) => mockWebStore(...args),
  deleteWebSecretsByPrefix: (...args: unknown[]) => mockPurge(...args),
}))
jest.mock("@/lib/accounts/active-account-id", () => ({ getActiveAccountId: () => "acct_1" }))
jest.mock("@/lib/platform/detect", () => ({ isHeadlessHost: () => mockPlatform === "headless" }))
jest.mock("@/lib/tauri", () => ({
  isTauri: () => mockPlatform === "tauri",
  isCapacitor: () => mockPlatform === "phone",
}))

import {
  deleteHttpCredential,
  eraseHttpCredentials,
  getHttpCredential,
  listHttpCredentials,
  newHttpCredentialId,
  purgeWebHttpCredentials,
  saveHttpCredential,
} from "./http-credential-store"

const ID = "wfcred_0123456789abcdef"
const CREDENTIAL = { value: "k-1", origin: "https://a.example" }
const NAMESPACE = "workflow-http-credentials"

const originals = { indexedDB: globalThis.indexedDB, crypto: globalThis.crypto }
beforeEach(() => {
  jest.clearAllMocks()
  mockPlatform = "tauri"
  Object.defineProperty(globalThis, "indexedDB", { value: {}, configurable: true })
})
afterAll(() => {
  Object.defineProperty(globalThis, "indexedDB", {
    value: originals.indexedDB,
    configurable: true,
  })
})

it("makes ids it accepts", async () => {
  const id = newHttpCredentialId()
  await saveHttpCredential(id, CREDENTIAL)
  expect(mockNative.save).toHaveBeenCalledWith(id, JSON.stringify(CREDENTIAL))
})

it("keeps a desktop key in this process's own store, and a Host's in its service store", async () => {
  await saveHttpCredential(ID, CREDENTIAL)
  expect(mockLocal).toHaveBeenCalledWith(NAMESPACE)
  expect(mockRouted).not.toHaveBeenCalled()

  mockPlatform = "headless"
  await deleteHttpCredential(ID)
  expect(mockRouted).toHaveBeenCalledWith(NAMESPACE)
  expect(mockNative.delete).toHaveBeenCalledWith(ID)
})

it("scopes a browser's keys to the account, and can drop them all", async () => {
  mockPlatform = "web"
  mockWeb.load.mockResolvedValue(JSON.stringify(CREDENTIAL))
  expect(await getHttpCredential(ID)).toEqual(CREDENTIAL)
  expect(mockWeb.load).toHaveBeenCalledWith(`workflow-http:acct_1:${ID}`)
  const [, options] = mockWebStore.mock.calls[0] as [
    unknown,
    { accountIdForName: (name: string) => string },
  ]
  expect(options.accountIdForName(`workflow-http:acct_1:${ID}`)).toBe("acct_1")

  expect(await purgeWebHttpCredentials("acct_1")).toBe(true)
  expect(mockPurge).toHaveBeenCalledWith("workflow-http:acct_1:", {
    vaultPrefix: `keyring:${NAMESPACE}:`,
    localAccountId: "acct_1",
  })
  mockPlatform = "tauri"
  expect(await purgeWebHttpCredentials("acct_1")).toBe(false)
  expect(mockPurge).toHaveBeenCalledTimes(1)
})

it("erases the keys of the account it is given, and names the ones left behind", async () => {
  mockPlatform = "web"
  const other = "wfcred_fedcba9876543210"
  mockWeb.delete.mockImplementation(async (name: string) => {
    if (name.endsWith(other)) throw new Error("locked")
  })
  expect(await eraseHttpCredentials([ID, other], "acct_2")).toEqual([other])
  expect(mockWeb.delete).toHaveBeenCalledWith(`workflow-http:acct_2:${ID}`)
})

it("lists the site of the keys that exist, never the key", async () => {
  mockNative.load.mockImplementation(async (id: string) =>
    id === ID ? JSON.stringify(CREDENTIAL) : null
  )
  const missing = "wfcred_fedcba9876543210"
  const listed = await listHttpCredentials([ID, missing, "keyring:cognia-provider-secrets:db"])
  expect(listed).toEqual([{ id: ID, origin: "https://a.example" }])
  // A reference to another subsystem's secret is not even looked up.
  expect(mockNative.load).toHaveBeenCalledTimes(2)
})

it("refuses a foreign id, an empty key and an address with a path", async () => {
  await expect(saveHttpCredential("other/key", CREDENTIAL)).rejects.toThrow("Not the id")
  await expect(deleteHttpCredential("other/key")).rejects.toThrow("Not the id")
  await expect(saveHttpCredential(ID, { ...CREDENTIAL, value: "" })).rejects.toThrow("value")
  await expect(
    saveHttpCredential(ID, { ...CREDENTIAL, origin: "https://a.example/x" })
  ).rejects.toThrow("origin")
  expect(mockNative.save).not.toHaveBeenCalled()
})
