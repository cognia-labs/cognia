/**
 * @jest-environment jsdom
 */

import React from "react"
import { render, screen, waitFor } from "@testing-library/react"

const syncAllowedRootsToRust = jest.fn()
jest.mock("@/lib/files/allowed-roots-sync", () => ({
  syncAllowedRootsToRust: () => syncAllowedRootsToRust(),
}))

const subscribeUnsub = jest.fn()
const subscribe = jest.fn((..._a: unknown[]) => subscribeUnsub)
jest.mock("@/stores/project/project-store", () => ({
  useProjectStore: { subscribe: (...a: unknown[]) => subscribe(...a) },
}))
const accountSubscribeUnsub = jest.fn()
const accountSubscribe = jest.fn((..._a: unknown[]) => accountSubscribeUnsub)
jest.mock("@/stores/account/account-store", () => ({
  useAccountStore: { subscribe: (...a: unknown[]) => accountSubscribe(...a) },
}))

import { AllowedRootsSyncProvider } from "./allowed-roots-sync-provider"

beforeEach(() => {
  syncAllowedRootsToRust.mockReset().mockResolvedValue(undefined)
  subscribe.mockClear()
  subscribeUnsub.mockClear()
  accountSubscribe.mockClear()
  accountSubscribeUnsub.mockClear()
})

it("syncs the allowed roots once on mount and renders children", async () => {
  render(
    <AllowedRootsSyncProvider>
      <span>child</span>
    </AllowedRootsSyncProvider>
  )
  expect(screen.getByText("child")).toBeInTheDocument()
  await waitFor(() => expect(syncAllowedRootsToRust).toHaveBeenCalledTimes(1))
  expect(subscribe).toHaveBeenCalledTimes(1)
  expect(accountSubscribe).toHaveBeenCalledTimes(1)
})

it("replaces allowed roots after account lock or switch", async () => {
  render(
    <AllowedRootsSyncProvider>
      <span>child</span>
    </AllowedRootsSyncProvider>
  )
  await waitFor(() => expect(accountSubscribe).toHaveBeenCalledTimes(1))
  const listener = accountSubscribe.mock.calls[0][0] as (s: unknown, p: unknown) => void
  syncAllowedRootsToRust.mockClear()
  listener(
    { unlockedAccountId: null, accountRevision: 2 },
    { unlockedAccountId: "account-a", accountRevision: 1 }
  )
  expect(syncAllowedRootsToRust).toHaveBeenCalledTimes(1)
})

it("re-syncs allowed roots only when the projects array changes", async () => {
  render(
    <AllowedRootsSyncProvider>
      <span>child</span>
    </AllowedRootsSyncProvider>
  )
  await waitFor(() => expect(subscribe).toHaveBeenCalledTimes(1))
  const listener = subscribe.mock.calls[0][0] as (s: unknown, p: unknown) => void
  const projects = [{ id: "p1" }]
  syncAllowedRootsToRust.mockClear()
  listener({ projects }, { projects }) // unchanged ref → no re-sync
  expect(syncAllowedRootsToRust).not.toHaveBeenCalled()
  listener({ projects: [{ id: "p2" }] }, { projects }) // changed ref → re-sync
  expect(syncAllowedRootsToRust).toHaveBeenCalledTimes(1)
})

it("unsubscribes from the project store on unmount", () => {
  const { unmount } = render(
    <AllowedRootsSyncProvider>
      <span>child</span>
    </AllowedRootsSyncProvider>
  )
  unmount()
  expect(subscribeUnsub).toHaveBeenCalledTimes(1)
  expect(accountSubscribeUnsub).toHaveBeenCalledTimes(1)
})
