/** @jest-environment jsdom */
import { fireEvent, screen, within } from "@testing-library/react"

import type { ServiceEntry } from "@/hooks/external-services/use-service-entries"
import { renderPage } from "./openapi/test-support"
import { ServiceList, visibleServiceEntries } from "./service-list"

const entry = (id: string, group: string, name: string, overrides: object = {}) =>
  ({
    id,
    kind: "orphan",
    group,
    name,
    detail: "MCP server",
    tone: "ready",
    status: "Connected",
    ...overrides,
  }) as ServiceEntry
const ENTRIES = [
  entry("a", "services", "Figma"),
  entry("b", "apis", "Notes", { detail: "api.notes.test" }),
  entry("c", "websites", "Shop", { tone: "attention", status: "Sign-in needed" }),
]
const names = (entries: readonly ServiceEntry[]) => entries.map(({ name }) => name)

it("searches the name, the detail and the state, in any order of the words", () => {
  expect(names(visibleServiceEntries(ENTRIES, "", "all"))).toEqual(["Figma", "Notes", "Shop"])
  expect(names(visibleServiceEntries(ENTRIES, "  NOTES.test note ", "all"))).toEqual(["Notes"])
  expect(names(visibleServiceEntries(ENTRIES, "sign-in", "all"))).toEqual(["Shop"])
  expect(names(visibleServiceEntries(ENTRIES, "", "attention"))).toEqual(["Shop"])
  expect(visibleServiceEntries(ENTRIES, "figma", "attention")).toEqual([])
})

const show = (overrides: Partial<Parameters<typeof ServiceList>[0]> = {}) => {
  const on = { onQuery: jest.fn(), onFilter: jest.fn(), onSelect: jest.fn() }
  renderPage(
    <ServiceList
      entries={ENTRIES}
      visible={ENTRIES}
      activeId="b"
      query=""
      filter="all"
      {...on}
      {...overrides}
    />
  )
  return on
}

it("lists the entries by kind and marks the open one", () => {
  const { onSelect } = show()
  const websites = within(screen.getByRole("region", { name: /^Websites/ }))
  const shop = websites.getByRole("button", { name: /Shop.*Sign-in needed/ })
  expect(shop).toHaveAttribute("data-tone", "attention")
  expect(shop).not.toHaveAttribute("aria-current")
  expect(screen.getByTestId("service-entry-b")).toHaveAttribute("aria-current", "true")
  // A kind without entries has no heading.
  expect(screen.queryByRole("region", { name: /^Accounts/ })).not.toBeInTheDocument()
  fireEvent.click(shop)
  expect(onSelect).toHaveBeenCalledWith(ENTRIES[2])
})

it("offers the filter only while something waits for the person, or to leave it", () => {
  const { onFilter, onQuery } = show()
  fireEvent.click(screen.getByText("Needs attention 1"))
  expect(onFilter).toHaveBeenCalledWith("attention")
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "fig" } })
  expect(onQuery).toHaveBeenCalledWith("fig")
})

it("keeps quiet about attention when nothing needs it, and says when nothing matches", () => {
  const settled = ENTRIES.slice(0, 2)
  show({ entries: settled, visible: [], query: "zzz" })
  expect(screen.queryByText(/Needs attention/)).not.toBeInTheDocument()
  expect(screen.getByText("No service matches.")).toBeInTheDocument()
})

it("keeps the way back to all entries after the last one was settled", () => {
  show({ entries: ENTRIES.slice(0, 2), visible: [], filter: "attention" })
  expect(screen.getByText("All 2")).toBeInTheDocument()
})
