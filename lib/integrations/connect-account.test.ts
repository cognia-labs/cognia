import type { PluginIntegrationDef } from "@cognia/plugin-contract/types/plugin/plugin-integration"
import { putAuthConnection } from "@/lib/db/auth-connections"
import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { getHostAuthSession } from "@/lib/plugin/api/auth-api"
import { createIntegrationsAPI } from "@/lib/plugin/api/integrations-api"
import { createAuthConnectionsAPI } from "@/lib/plugin/auth/connections-api"
import {
  authorizeIntegrationConnection,
  connectIntegrationAccount,
  readConnectionAccess,
} from "./connect-account"
import { accountRow, connectionRow } from "./github-test-support"
import { checkIntegrationAccountHealth } from "./providers"

const mockRemoveSession = jest.fn()
const mockJoinEndpoint = jest.fn()
const mockCreateAccount = jest.fn()
jest.mock("@/lib/plugin/api/auth-api", () => ({ getHostAuthSession: jest.fn() }))
jest.mock("@/lib/plugin/api/integrations-api", () => ({ createIntegrationsAPI: jest.fn() }))
jest.mock("@/lib/plugin/auth/connections-api", () => ({ createAuthConnectionsAPI: jest.fn() }))
jest.mock("@/lib/plugin/auth/auth-provider-registry", () => ({
  ...jest.requireActual("@/lib/plugin/auth/auth-provider-registry"),
  getProvider: () => ({ removeSession: mockRemoveSession }),
}))
jest.mock("./github-app-endpoint", () => ({
  joinGithubAppEndpoint: (...args: unknown[]) => mockJoinEndpoint(...args),
}))
jest.mock("./providers", () => ({ checkIntegrationAccountHealth: jest.fn() }))
jest.mock("@/lib/db/integrations", () => ({
  ...jest.requireActual("@/lib/db/integrations"),
  createIntegrationAccount: (...args: unknown[]) => mockCreateAccount(...args),
}))

const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(async () => {
  await restoreDb()
  jest.resetAllMocks()
  jest
    .mocked(checkIntegrationAccountHealth)
    .mockResolvedValue({ health: "healthy", checkedAt: "2026-01-01T00:00:00.000Z" })
})

const appDefinition = {
  id: "tracker",
  label: "Tracker",
  authStrategies: [
    { id: "app", type: "app", label: "App", providerId: "tracker-app", scopes: ["read"] },
  ],
} as unknown as PluginIntegrationDef
const connect = (label?: string) =>
  connectIntegrationAccount({
    pluginId: "tracker-plugin",
    definition: appDefinition,
    strategy: appDefinition.authStrategies[0],
    configuration: { key: "secret" },
    label,
    dedicatedAppConfirmed: true,
  })

describe("connectIntegrationAccount", () => {
  beforeEach(() =>
    jest.mocked(getHostAuthSession).mockResolvedValue({
      id: "s1",
      accessToken: "t",
      account: { id: "9", label: "Acme" },
      scopes: [],
    })
  )

  it("signs in as the person at the device, once, and checks the new account", async () => {
    const row = accountRow("new", { providerId: "tracker-app" })
    mockCreateAccount.mockResolvedValue(row)
    expect(await connect()).toEqual(row)
    expect(jest.mocked(getHostAuthSession).mock.calls).toEqual([
      [
        "tracker-app",
        ["read"],
        { createIfNone: true, forceNewSession: true, configuration: { key: "secret" } },
        { localAuthorization: LOCAL_PERSON_RUN },
      ],
    ])
    expect(mockCreateAccount).toHaveBeenCalledWith("tracker-plugin", {
      integrationId: "tracker",
      providerId: "tracker-app",
      authSessionId: "s1",
      remoteAccountId: "9",
      label: "Acme",
      dedicatedAppConfirmed: true,
    })
    expect(mockJoinEndpoint).toHaveBeenCalledWith(row)
    expect(checkIntegrationAccountHealth).toHaveBeenCalledWith("tracker-plugin", "new", {
      localAuthorization: LOCAL_PERSON_RUN,
    })
  })

  it("keeps the account when the first check fails, and the name a person gave it", async () => {
    mockCreateAccount.mockResolvedValue(accountRow("new"))
    jest.mocked(checkIntegrationAccountHealth).mockRejectedValue(new Error("offline"))
    await expect(connect("Work")).resolves.toMatchObject({ id: "new" })
    expect(mockCreateAccount.mock.calls[0][1]).toMatchObject({ label: "Work" })
    expect(mockRemoveSession).not.toHaveBeenCalled()
  })

  it("forgets the credential when no account could be made of it", async () => {
    mockCreateAccount.mockRejectedValue(new Error("full"))
    await expect(connect()).rejects.toThrow("full")
    expect(mockRemoveSession).toHaveBeenCalledWith("s1")
  })

  it("leaves a credential that another account uses", async () => {
    await getDb().integrationAccounts.add(accountRow("old", { authSessionId: "s1" }))
    mockCreateAccount.mockRejectedValue(new Error("full"))
    await expect(connect()).rejects.toThrow("full")
    expect(mockRemoveSession).not.toHaveBeenCalled()
  })
})

const calendar = {
  id: "calendar",
  label: "Calendar",
  authStrategies: [
    {
      id: "connection",
      type: "connection",
      label: "Sign in",
      service: "auth.calendar",
      scopes: ["read"],
      writeScopes: ["read", "write"],
      consumerOperations: { read: ["calendar.list"], write: ["calendar.create"] },
    },
  ],
} as unknown as PluginIntegrationDef

describe("authorizeIntegrationConnection", () => {
  const get = jest.fn()
  const requestGrant = jest.fn()
  const updateAccount = jest.fn()
  const checkAccountHealth = jest.fn()
  const authorize = (access: "read" | "write", expectedRef?: string) =>
    authorizeIntegrationConnection({
      pluginId: "calendar-plugin",
      definition: calendar,
      access,
      expectedRef,
      label: "Work",
    })

  beforeEach(async () => {
    const row = accountRow("cal", { pluginId: "calendar-plugin", connectionId: "c1" })
    await getDb().integrationAccounts.add(row)
    get.mockResolvedValue({ ref: "c1" })
    requestGrant.mockResolvedValue({ granted: true })
    jest
      .mocked(createAuthConnectionsAPI)
      .mockReturnValue({ get, requestGrant } as unknown as ReturnType<
        typeof createAuthConnectionsAPI
      >)
    jest.mocked(createIntegrationsAPI).mockReturnValue({
      listAccounts: async () => [row],
      updateAccount,
      checkAccountHealth,
    } as unknown as ReturnType<typeof createIntegrationsAPI>)
  })

  it.each([
    ["read", ["calendar.list"], ["read"]],
    ["write", ["calendar.create"], ["read", "write"]],
  ] as const)("asks for %s and nothing else", async (access, operations, scopes) => {
    await expect(authorize(access)).resolves.toMatchObject({ id: "cal" })
    expect(requestGrant).toHaveBeenCalledWith("c1", { operations, scopes })
    expect(updateAccount).toHaveBeenCalledWith("cal", { label: "Work" })
  })

  it("refuses someone else's sign-in for an account that is there", async () => {
    await expect(authorize("read", "c2")).rejects.toThrow("different account")
    expect(requestGrant).not.toHaveBeenCalled()
  })

  it("stops when the person says no", async () => {
    requestGrant.mockResolvedValue({ granted: false, reason: "denied" })
    await expect(authorize("read")).rejects.toThrow("denied")
    expect(checkAccountHealth).not.toHaveBeenCalled()
  })
})

describe("readConnectionAccess", () => {
  const account = accountRow("cal", { pluginId: "calendar-plugin", connectionId: "c1" })
  const grant = (operations: string[], connectionRevision = 3) =>
    getDb().capabilityGrants.add({
      id: operations.join(),
      connectionId: "p1",
      consumerPluginId: "calendar-plugin",
      connectionRevision,
      providerFingerprint: "f",
      accountId: "cal",
      operationPatterns: operations,
      allowDestructive: false,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    } as never)

  beforeEach(async () => {
    await putAuthConnection(connectionRow("c1", undefined, { revision: 3, status: "connected" }))
    await getDb().serviceConnections.add({
      id: "p1",
      pluginId: "calendar-plugin",
      serviceId: "calendar",
      providerFingerprint: "f",
      providerRef: { kind: "integration", accountId: "cal", authConnectionRef: "c1" },
    } as never)
  })

  it("reads each decision apart", async () => {
    expect(await readConnectionAccess(account, calendar)).toEqual({ read: false, write: false })
    await grant(["calendar.list"])
    expect(await readConnectionAccess(account, calendar)).toEqual({ read: true, write: false })
    await grant(["calendar.create"])
    expect(await readConnectionAccess(account, calendar)).toEqual({ read: true, write: true })
  })

  it("does not count a decision about an earlier sign-in", async () => {
    await grant(["calendar.list"], 2)
    expect(await readConnectionAccess(account, calendar)).toEqual({ read: false, write: false })
  })

  it("lets a plugin use the connection it brought itself", async () => {
    await getDb().authConnections.update("c1" as never, { ownerPluginId: "calendar-plugin" })
    expect(await readConnectionAccess(account, calendar)).toEqual({ read: true, write: true })
  })
})
