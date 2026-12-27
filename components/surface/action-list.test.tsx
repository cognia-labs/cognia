/** @jest-environment jsdom */

import { fireEvent, render, screen, within } from "@testing-library/react"

import { ActionList, ActionNote, ActionRow, ActionSection } from "./action-list"

describe("ActionSection", () => {
  it("is a region named by its title, with one control for the whole section", () => {
    render(
      <ActionSection title="Local preview" action={<button type="button">Refresh</button>}>
        <p>body</p>
      </ActionSection>
    )
    const region = screen.getByRole("region", { name: "Local preview" })
    expect(within(region).getByRole("heading", { name: "Local preview" })).toBeInTheDocument()
    expect(within(region).getByRole("button", { name: "Refresh" })).toBeInTheDocument()
    expect(region).toHaveTextContent("body")
  })
})

describe("ActionRow", () => {
  it("opens from anywhere on the row and shows its trailing text", () => {
    const onClick = jest.fn()
    render(
      <ActionList>
        <ActionRow
          icon={<svg />}
          label="Vite App"
          description="/repo"
          meta="Port 5173"
          onClick={onClick}
        />
      </ActionList>
    )
    const row = screen.getByRole("button", { name: /Vite App/ })
    expect(row).toHaveTextContent("Vite App/repoPort 5173")
    fireEvent.click(row)
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it("keeps a second control outside the row's own button", () => {
    const onClick = jest.fn()
    const onStop = jest.fn()
    render(
      <ActionList>
        <ActionRow
          icon={<svg />}
          label="site"
          onClick={onClick}
          action={
            <button type="button" onClick={onStop}>
              Stop
            </button>
          }
        />
      </ActionList>
    )
    fireEvent.click(screen.getByRole("button", { name: "Stop" }))
    expect(onStop).toHaveBeenCalledTimes(1)
    expect(onClick).not.toHaveBeenCalled()
    expect(screen.getByRole("button", { name: "site" })).not.toContainElement(
      screen.getByRole("button", { name: "Stop" })
    )
  })
})

it("draws a note as part of the list, not as something to press", () => {
  render(
    <ActionList>
      <ActionNote tone="destructive" role="alert">
        Could not look for local servers.
      </ActionNote>
    </ActionList>
  )
  expect(screen.getByRole("alert")).toHaveTextContent("Could not look for local servers.")
  expect(screen.queryByRole("button")).toBeNull()
})
