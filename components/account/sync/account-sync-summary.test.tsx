/** @jest-environment jsdom */

jest.mock("next-intl", () => ({
  useTranslations: () => jest.requireActual("./test-intl").echoTranslations(),
}))
jest.mock("@/lib/account-sync/feature-flag", () => ({ accountSyncEnabled: jest.fn(() => false) }))

import { render, screen } from "@testing-library/react"

import { TABLE_POLICIES } from "@/lib/account-sync/data/tables"
import { accountSyncEnabled } from "@/lib/account-sync/feature-flag"

import { AccountSyncSummary } from "./account-sync-summary"

describe("AccountSyncSummary", () => {
  it("names account sync as not in this build when the flag is off (the production default)", () => {
    render(<AccountSyncSummary />)
    const line = screen.getByTestId("account-sync-not-in-build")
    expect(line).toHaveTextContent("notInBuild")
    expect(line).toHaveAttribute("title", "notInBuildHint")
    expect(screen.queryByTestId("account-sync-capability-summary")).toBeNull()
  })

  it("counts what can sync and renders the expandable policy-driven capability list when account sync is enabled", () => {
    jest.mocked(accountSyncEnabled).mockReturnValue(true)
    render(<AccountSyncSummary />)
    expect(screen.getByTestId("account-sync-capability-summary")).toHaveTextContent(
      `enabled(${Object.keys(TABLE_POLICIES).length})`
    )
    expect(screen.getByTestId("account-sync-capability")).toBeInTheDocument()
    expect(screen.queryByTestId("account-sync-not-in-build")).toBeNull()
  })
})
