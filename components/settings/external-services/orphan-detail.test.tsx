/** @jest-environment jsdom */
import { fireEvent, screen } from "@testing-library/react"

import type { ServiceEntry } from "@/hooks/external-services/use-service-entries"
import { renderPage } from "./openapi/test-support"
import { OrphanDetail } from "./orphan-detail"

const show = (connection: object) => {
  const onToggle = jest.fn()
  renderPage(
    <OrphanDetail
      entry={
        {
          id: "orphan:o1",
          kind: "orphan",
          group: "others",
          name: "Old tool",
          detail: "MCP server",
          tone: "idle",
          status: "Paused",
          connection: { id: "o1", providerRef: { kind: "mcp", serverId: "s" }, ...connection },
        } as unknown as Extract<ServiceEntry, { kind: "orphan" }>
      }
      onToggle={onToggle}
    />
  )
  return { onToggle, toggle: screen.getByRole("switch", { name: "Use Old tool" }) }
}

it("says where it comes from and can be paused", () => {
  const { onToggle, toggle } = show({ status: "connected" })
  expect(screen.getByText("Rows left behind by a plugin that was removed.")).toBeInTheDocument()
  expect(toggle).toBeChecked()
  fireEvent.click(toggle)
  expect(onToggle).toHaveBeenCalledTimes(1)
})

it("stays paused while its plugin holds it", () => {
  const { toggle } = show({ status: "suspended", suspendedBy: "plugin" })
  expect(toggle).not.toBeChecked()
  expect(toggle).toBeDisabled()
})
