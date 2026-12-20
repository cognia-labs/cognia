import { render, screen } from "@testing-library/react"
import {
  DEFAULT_RETRY_POLICY,
  DEFAULT_WORKFLOW_SETTINGS,
} from "@cognia/plugin-contract/types/workflow/visual"
import { DefaultsTab } from "./defaults-tab"

describe("DefaultsTab", () => {
  it("shows the run policy new workflows inherit", () => {
    render(<DefaultsTab />)
    expect(screen.getByText("Run policy")).toBeInTheDocument()
    expect(screen.getByText("Error policy")).toBeInTheDocument()
    expect(screen.getByText(DEFAULT_WORKFLOW_SETTINGS.errorPolicy)).toBeInTheDocument()
    const seconds = Math.round(DEFAULT_WORKFLOW_SETTINGS.timeoutMs / 1000)
    expect(screen.getByText(seconds === 1 ? "1 second" : `${seconds} seconds`)).toBeInTheDocument()
    expect(screen.getByText("Concurrent runs")).toBeInTheDocument()
  })

  it("shows the retry defaults in milliseconds", () => {
    render(<DefaultsTab />)
    expect(screen.getByText("Retry defaults")).toBeInTheDocument()
    expect(screen.getByText(`${DEFAULT_RETRY_POLICY.baseMs} ms`)).toBeInTheDocument()
    if (DEFAULT_RETRY_POLICY.maxMs)
      expect(screen.getByText(`${DEFAULT_RETRY_POLICY.maxMs} ms`)).toBeInTheDocument()
    else expect(screen.queryByText("Max delay")).not.toBeInTheDocument()
  })

  it("explains where workflow secrets live", () => {
    render(<DefaultsTab />)
    expect(screen.getByText("Secrets & credentials")).toBeInTheDocument()
    expect(screen.getByText(/reference secrets by id only/)).toBeInTheDocument()
  })
})
