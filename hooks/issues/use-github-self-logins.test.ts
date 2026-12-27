/** @jest-environment jsdom */

const mockAccounts = jest.fn()
jest.mock("@/lib/db/integrations", () => ({
  listAllIntegrationAccounts: (...args: unknown[]) => mockAccounts(...args),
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

it("names the enabled GitHub accounts, and nobody until they are read", async () => {
  mockAccounts.mockResolvedValue([
    { remoteAccountId: "ada", enabled: true },
    { remoteAccountId: "old-ada", enabled: false },
  ])
  const { result } = renderHook(() => useGithubSelfLogins())
  expect(result.current).toEqual([])
  await waitFor(() => expect(answer).toEqual(["ada"]))
  expect(mockAccounts).toHaveBeenCalledWith({ integrationId: "github" })
})
