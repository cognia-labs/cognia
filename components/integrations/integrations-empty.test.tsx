import { fireEvent, render, screen } from "@testing-library/react"
import type { IntegrationEntry } from "./integration-labels"
import { IntegrationsEmpty } from "./integrations-empty"

const github = {
  pluginId: "github-delivery",
  definition: { id: "github", label: "GitHub" },
} as unknown as IntegrationEntry

it("starts with a service that can be connected now", () => {
  const onConnect = jest.fn()
  render(<IntegrationsEmpty entries={[github]} onConnect={onConnect} />)
  expect(screen.getByRole("heading", { name: "No service is connected yet" })).toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: /^GitHub/ }))
  expect(onConnect).toHaveBeenCalledWith(github)
})

it("points at the marketplace when no plugin offers one", () => {
  render(
    <IntegrationsEmpty entries={[]} onConnect={jest.fn()}>
      <p>leftovers</p>
    </IntegrationsEmpty>
  )
  expect(screen.getByText(/Install a plugin with an integration first/)).toBeInTheDocument()
  expect(screen.getByRole("link")).toHaveAttribute("href", "/plugins?section=discover")
  expect(screen.queryByRole("button")).not.toBeInTheDocument()
  expect(screen.getByText("leftovers")).toBeInTheDocument()
})
