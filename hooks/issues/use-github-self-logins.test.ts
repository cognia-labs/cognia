/** @jest-environment jsdom */

const mockAccounts = jest.fn()
const mockConnections = jest.fn()
jest.mock("@/lib/db/integrations", () => ({
  listAllIntegrationAccounts: (...args: unknown[]) => mockAccounts(...args),
}))
jest.mock("@/lib/integrations/github-connection", () => ({
  listGithubConnections: () => mockConnections(),
}))
let answer: unknown
jest.mock("@/hooks/data", () => ({
  useClientLiveQuery: (read: () => Promise<unknown>) => {
    void read().then((value) => {
      answer = value
    })
    return undefined
  },
}))

import { renderHook, waitFor } from "@testing-library/react"
import { useGithubSelfLogins } from "./use-github-self-logins"

it("names the people GitHub confirmed, and nobody until they are read", async () => {
  mockConnections.mockResolvedValue([
    { id: "conn-ada", accountLabel: "ada" },
    { id: "conn-old", accountLabel: "old-ada" },
  ])
  mockAccounts.mockResolvedValue([
    { connectionId: "conn-ada", remoteAccountId: "1", enabled: true },
    // The same person, taken over from two accounts of an earlier version.
    { connectionId: "conn-ada", remoteAccountId: "1", enabled: true },
    { connectionId: "conn-old", remoteAccountId: "2", enabled: false },
    // Whatever somebody typed, and an App installation: neither is a login.
    { remoteAccountId: "My work account", enabled: true },
    { providerId: "github-app", remoteAccountId: "4711", enabled: true },
  ])
  const { result } = renderHook(() => useGithubSelfLogins())
  expect(result.current).toEqual([])
  await waitFor(() => expect(answer).toEqual(["ada"]))
  expect(mockAccounts).toHaveBeenCalledWith({ integrationId: "github" })
})
