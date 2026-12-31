const mockAccounts = jest.fn()
const mockConnections = jest.fn()
jest.mock("@/lib/db/integrations", () => ({
  listAllIntegrationAccounts: (...args: unknown[]) => mockAccounts(...args),
}))
jest.mock("@/lib/integrations/github-connection", () => ({
  listGithubConnections: () => mockConnections(),
}))

import { readGithubSelfLogins } from "./github-self"

it("names the people GitHub confirmed, once each, and nobody else", async () => {
  mockConnections.mockResolvedValue([
    { id: "conn-ada", accountLabel: "ada" },
    { id: "conn-old", accountLabel: "old-ada" },
  ])
  mockAccounts.mockResolvedValue([
    { connectionId: "conn-ada", enabled: true },
    { connectionId: "conn-ada", enabled: true },
    { connectionId: "conn-old", enabled: false },
    { remoteAccountId: "My work account", enabled: true },
    { providerId: "github-app", remoteAccountId: "4711", enabled: true },
  ])
  await expect(readGithubSelfLogins()).resolves.toEqual(["ada"])
  expect(mockAccounts).toHaveBeenCalledWith({ integrationId: "github" })
})

it("knows nobody when no GitHub account is linked", async () => {
  mockConnections.mockResolvedValue([])
  mockAccounts.mockResolvedValue([])
  await expect(readGithubSelfLogins()).resolves.toEqual([])
})
