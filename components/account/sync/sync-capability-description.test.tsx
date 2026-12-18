/** @jest-environment jsdom */

jest.mock("next-intl", () => ({
  useTranslations: () => jest.requireActual("./test-intl").echoTranslations(),
}))

import { render, renderHook, screen, within } from "@testing-library/react"

import {
  SYNCED_TABLES,
  TABLE_POLICIES,
  localFields,
  syncedFields,
} from "@/lib/account-sync/data/tables"

import { SyncCapabilityDescription, useSyncedTableLabels } from "./sync-capability-description"

describe("SyncCapabilityDescription", () => {
  it("represents every table policy with its class, fields and exclusions", () => {
    render(<SyncCapabilityDescription />)
    expect(screen.getByTestId("account-sync-capability")).toHaveTextContent(
      `title(${SYNCED_TABLES.length})`
    )
    const entries = screen.getAllByTestId(/^account-sync-capability-[a-zA-Z]+$/)
    expect(entries.map((entry) => entry.dataset.testid)).toEqual(
      Object.keys(TABLE_POLICIES).map((table) => `account-sync-capability-${table}`)
    )
    for (const [table, policy] of Object.entries(TABLE_POLICIES)) {
      const entry = screen.getByTestId(`account-sync-capability-${table}`)
      const synced = syncedFields(policy)
      const local = localFields(policy)
      expect(entry).toHaveAttribute("data-class", policy.cls)
      expect(entry).toHaveTextContent(`tables.${table}`)
      expect(entry).toHaveTextContent(`class.${policy.cls}`)
      expect(entry).toHaveTextContent(
        `${policy.cls === "settings" ? "settingsCounts" : "counts"}(${synced.length},${local.length})`
      )
      const syncedList = within(screen.getByTestId(`account-sync-capability-${table}-synced`))
      const localList = within(screen.getByTestId(`account-sync-capability-${table}-local`))
      expect(syncedList.queryAllByRole("listitem").map((item) => item.textContent)).toEqual(synced)
      expect(localList.queryAllByRole("listitem").map((item) => item.textContent)).toEqual(local)
      const excludes = screen.queryByTestId(`account-sync-capability-${table}-excludes`)
      if (policy.excludes) expect(excludes).toHaveTextContent("excludes.builtIn")
      else expect(excludes).toBeNull()
    }
  })

  it("says so when a table keeps every field on the device", () => {
    render(<SyncCapabilityDescription />)
    expect(localFields(TABLE_POLICIES.sessionFolders)).toEqual([])
    expect(screen.getByTestId("account-sync-capability-sessionFolders-local")).toHaveTextContent(
      "none"
    )
  })
})

describe("useSyncedTableLabels", () => {
  it("lists the tables of a class in policy order", () => {
    const { result } = renderHook(() => useSyncedTableLabels())
    const content = SYNCED_TABLES.filter((table) => TABLE_POLICIES[table].cls === "content")
    expect(result.current("content")).toBe(
      content.map((table) => `tables.${table}`).join("listSeparator")
    )
    expect(result.current("settings")).toBe("tables.settings")
  })
})
