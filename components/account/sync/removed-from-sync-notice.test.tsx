/** @jest-environment jsdom */

jest.mock("next-intl", () => ({
  useTranslations: () => jest.requireActual("./test-intl").echoTranslations(),
}))

import { fireEvent, render, screen } from "@testing-library/react"

import type { RemovalDisposition, RemovalRecord } from "@/lib/account-sync/vault-store"

import { RemovedFromSyncNotice } from "./removed-from-sync-notice"

const AT = Date.UTC(2026, 9, 5)
const DATE = new Date(AT).toLocaleString()

function show(removal: Partial<RemovalRecord> = {}, onRejoin = jest.fn()) {
  render(
    <RemovedFromSyncNotice
      removal={{ at: AT, seq: 3, by: "dev_X", ...removal }}
      onRejoin={onRejoin}
    />
  )
  return onRejoin
}

const disposition = (partial: Partial<RemovalDisposition>): RemovalDisposition => ({
  at: AT + 1,
  profile: "locked",
  rememberedUnlock: "withdrawn",
  ...partial,
})

describe("RemovedFromSyncNotice", () => {
  it("says when, and by which device, this device was removed, and offers only to join again", () => {
    const onRejoin = show({ byName: "Laptop" })
    expect(screen.getByTestId("account-sync-removed")).toHaveTextContent("title")
    expect(screen.getByTestId("account-sync-removed-by")).toHaveTextContent(`by(${DATE},Laptop)`)
    expect(screen.getByTestId("account-sync-removed-sync")).toHaveTextContent("syncStopped")
    // Deleting the local profile stays a separate action with its own confirmation.
    expect(screen.getAllByRole("button")).toHaveLength(1)
    fireEvent.click(screen.getByTestId("account-sync-rejoin"))
    expect(onRejoin).toHaveBeenCalled()
  })

  it("names no device it could not identify, and says nothing it did not do", () => {
    show()
    expect(screen.getByTestId("account-sync-removed-by")).toHaveTextContent(
      `byAnotherDevice(${DATE})`
    )
    expect(screen.getByTestId("account-sync-removed")).toHaveAttribute("data-profile", "pending")
    expect(screen.queryByTestId("account-sync-removed-profile")).toBeNull()
    expect(screen.queryByTestId("account-sync-removed-remember")).toBeNull()
    expect(screen.getByTestId("account-sync-removed-local")).toHaveTextContent("localKept")
  })

  it("says the profile was locked and its remembered unlock turned off", () => {
    show({ disposition: disposition({}) })
    expect(screen.getByTestId("account-sync-removed")).toHaveAttribute("data-profile", "locked")
    expect(screen.getByTestId("account-sync-removed-profile")).toHaveTextContent("locked")
    expect(screen.getByTestId("account-sync-removed-remember")).toHaveTextContent(
      "rememberWithdrawn"
    )
    expect(screen.getByTestId("account-sync-removed-local")).toHaveTextContent("localKeptPassword")
  })

  it("says nothing was locked when the profile was not the open one", () => {
    show({ disposition: disposition({ profile: "not-open", rememberedUnlock: "off" }) })
    expect(screen.getByTestId("account-sync-removed-profile")).toHaveTextContent("notOpen")
    expect(screen.queryByTestId("account-sync-removed-remember")).toBeNull()
  })

  it("flags a remembered unlock that could not be turned off", () => {
    show({ disposition: disposition({ rememberedUnlock: "failed" }) })
    const line = screen.getByTestId("account-sync-removed-remember")
    expect(line).toHaveTextContent("rememberFailed")
    expect(line).toHaveClass("text-destructive")
  })

  it("says the device-managed workspace only stopped syncing, since it has no password", () => {
    show({
      disposition: disposition({ profile: "device-managed", rememberedUnlock: "not-applicable" }),
    })
    expect(screen.getByTestId("account-sync-removed")).toHaveAttribute(
      "data-profile",
      "device-managed"
    )
    expect(screen.getByTestId("account-sync-removed-profile")).toHaveTextContent("deviceManaged")
    expect(screen.queryByTestId("account-sync-removed-remember")).toBeNull()
    expect(screen.getByTestId("account-sync-removed-local")).toHaveTextContent(/^localKept$/)
  })
})
