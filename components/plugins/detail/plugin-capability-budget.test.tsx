import { fireEvent, render, screen } from "@testing-library/react"
import { usePluginCapabilityBudget } from "@/hooks/plugins/use-plugin-capability-budget"
import { PluginCapabilityBudget } from "./plugin-capability-budget"

jest.mock("@/hooks/plugins/use-plugin-capability-budget", () => ({
  usePluginCapabilityBudget: jest.fn(),
}))

it("shows the active token budget and sends tool switches through the shared hook", () => {
  const setToolEnabled = jest.fn()
  const tool = {
    name: "transcribe",
    description: "Speech",
    estimatedTokens: 10,
    enabled: true,
    registered: true,
    inputSchema: { type: "object" },
  }
  jest.mocked(usePluginCapabilityBudget).mockReturnValue({
    budget: {
      totalTokens: 20,
      enabledTokens: 10,
      tools: [tool, { ...tool, name: "format", enabled: false, registered: false }],
    },
    pendingTools: ["format"],
    loading: false,
    error: null,
    refresh: jest.fn(),
    setToolEnabled,
  })
  render(<PluginCapabilityBudget pluginId="example" />)
  const meter = screen.getByRole("meter")
  expect(meter).toHaveAttribute("aria-valuenow", "10")
  expect(meter).toHaveAttribute("aria-valuemax", "20")
  expect(screen.getByRole("switch", { name: "Offer format to agents" })).toBeDisabled()
  expect(screen.getByText("Not registered")).toBeVisible()
  fireEvent.click(screen.getByRole("button", { name: "Show the input schema of transcribe" }))
  expect(screen.getByText(/"type": "object"/)).toBeVisible()
  fireEvent.click(screen.getByRole("switch", { name: "Offer transcribe to agents" }))
  expect(setToolEnabled).toHaveBeenCalledWith("transcribe", false)
})
