const mockConnections = jest.fn()

jest.mock("@/lib/accounts/active-account-id", () => ({ getActiveAccountId: () => "account_1" }))
jest.mock("./connection", () => ({
  loadCollabConnection: (...args: Parameters<typeof mockConnections>) => mockConnections(...args),
}))

import { readCurrentCollabOrgId } from "./current-org"

describe("readCurrentCollabOrgId (F25)", () => {
  beforeEach(() => {
    mockConnections.mockReset()
  })

  it("is null without a configured server, without a person, or without an org", async () => {
    mockConnections.mockReturnValue(null)
    expect(
      await readCurrentCollabOrgId({
        registry: { get: jest.fn().mockResolvedValue({ userId: "user_1", orgId: "org_1" }) },
      })
    ).toBeNull()

    mockConnections.mockReturnValue({ baseUrl: "https://collab.test" })
    expect(
      await readCurrentCollabOrgId({ registry: { get: jest.fn().mockResolvedValue(null) } })
    ).toBeNull()
    expect(
      await readCurrentCollabOrgId({
        registry: { get: jest.fn().mockResolvedValue({ userId: "user_1" }) },
      })
    ).toBeNull()
  })

  it("names the bound org from the binding alone", async () => {
    mockConnections.mockReturnValue({ baseUrl: "https://collab.test" })
    const get = jest.fn().mockResolvedValue({ userId: "user_1", orgId: "org_1" })
    expect(await readCurrentCollabOrgId({ registry: { get } })).toBe("org_1")
    expect(get).toHaveBeenCalledWith("account_1")
  })

  it("uses the E2E context's org when one is present", async () => {
    expect(
      await readCurrentCollabOrgId({
        e2eContext: {
          orgId: "org_e2e",
          userId: "usr_e2e",
          baseUrl: "https://collab.test",
          accessToken: "t",
        },
      })
    ).toBe("org_e2e")
  })
})
