/** @jest-environment jsdom */

import { act, renderHook, waitFor } from "@testing-library/react"
import { putAuthConnection } from "@/lib/db/auth-connections"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { listIntegrationAccountUses } from "@/lib/integrations/account-consumers"
import {
  accountRow,
  connectionRow,
  personWith,
  tokenRow,
} from "@/lib/integrations/github-test-support"
import { useAccountLanes, useIntegrationAccounts } from "./use-integration-accounts"

jest.mock("@/lib/integrations/account-consumers", () => ({ listIntegrationAccountUses: jest.fn() }))
let mockRemoving: string[] = []
jest.mock("@/lib/db/integrations", () => ({
  ...jest.requireActual("@/lib/db/integrations"),
  isIntegrationAccountRemovalPending: async (id: string) => mockRemoving.includes(id),
}))

const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(async () => {
  await restoreDb()
  mockRemoving = []
  jest.mocked(listIntegrationAccountUses).mockReset().mockResolvedValue([])
})
const own = tokenRow("k1", { kind: "self" })
const connect = (...args: Parameters<typeof connectionRow>) =>
  putAuthConnection({ ...connectionRow(...args), identityKey: args[0] })

it("says nothing about the accounts before they are read", async () => {
  const { result, rerender } = renderHook(({ rows }) => useIntegrationAccounts(rows), {
    initialProps: { rows: undefined as IntegrationAccountRow[] | undefined },
  })
  await act(async () => {})
  expect(result.current).toBeUndefined()
  rerender({ rows: [] })
  await waitFor(() => expect(result.current).toEqual([]))
})

it("shows two stored accounts of one person as one, with their state", async () => {
  await connect("c1", [own, tokenRow("k2", { kind: "all" }, { status: "rejected" })])
  const rows = [accountRow("a", { connectionId: "c1" }), accountRow("b", { connectionId: "c1" })]
  const { result } = renderHook(() => useIntegrationAccounts(rows))
  await waitFor(() => expect(result.current).toHaveLength(1))
  expect(result.current![0]).toMatchObject({
    group: { id: "a", rows: [{ id: "a" }, { id: "b" }] },
    condition: { kind: "refused", count: 1 },
  })
})

it("shows a GitHub App with the state of its key", async () => {
  const key = tokenRow("k1", { kind: "all" }, { format: "app-key", status: "rejected" })
  await connect("c1", [key], { providerId: "github-app", clientId: "github-app:7" })
  const rows = [accountRow("a", { providerId: "github-app", connectionId: "c1" })]
  const { result } = renderHook(() => useIntegrationAccounts(rows))
  await waitFor(() => expect(result.current).toHaveLength(1))
  expect(result.current![0]).toMatchObject({
    group: { connection: { id: "c1", keys: [{ id: "k1" }] } },
    condition: { kind: "refused", count: 1 },
  })
})

it("says an account is going away only when all of it is", async () => {
  await connect("c1", [own])
  mockRemoving = ["a"]
  const rows = [
    accountRow("a", { connectionId: "c1" }),
    accountRow("b", { connectionId: "c1" }),
    accountRow("c", { providerId: "lark-user" }),
  ]
  const kinds = () => result.current?.map(({ condition }) => condition.kind)
  const { result, unmount } = renderHook(() => useIntegrationAccounts(rows))
  await waitFor(() => expect(kinds()).toEqual(["ok", "ok"]))
  unmount()
  mockRemoving = ["a", "b"]
  const second = renderHook(() => useIntegrationAccounts(rows))
  await waitFor(() =>
    expect(second.result.current?.map(({ condition }) => condition.kind)).toEqual([
      "removing",
      "ok",
    ])
  )
})

it("keeps the account on the page when its consumers cannot be read", async () => {
  const bot = { kind: "bot" as const, id: "b1", name: "Reviewer", repositories: [] }
  const group = personWith([own])
  jest.mocked(listIntegrationAccountUses).mockResolvedValueOnce([bot])
  const { result } = renderHook(() => useAccountLanes(group))
  expect(result.current).toEqual([{ id: "k1", key: own, state: "ok", uses: [] }])
  await waitFor(() => expect(result.current[0].uses).toEqual([bot]))

  jest.mocked(listIntegrationAccountUses).mockRejectedValue(new Error("no table"))
  const broken = renderHook(() => useAccountLanes(group))
  await act(async () => {})
  expect(broken.result.current).toEqual([{ id: "k1", key: own, state: "ok", uses: [] }])
})
