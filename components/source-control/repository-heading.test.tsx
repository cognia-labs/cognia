import { fireEvent, render, screen } from "@testing-library/react"
import { RepositoryHeading } from "./repository-heading"

describe("RepositoryHeading", () => {
  it("says what it is on and what there is to do", () => {
    render(
      <RepositoryHeading
        id="r"
        label="Engine"
        detail="//main"
        title="/work/engine"
        ahead={1}
        behind={2}
        count={5}
        conflicts={1}
        error="server down"
        open
        current
        onToggle={() => {}}
      />
    )
    const row = screen.getByTestId("repository-row-r")
    expect(row).toHaveTextContent("Engine//main")
    expect(row).toHaveAttribute("title", "/work/engine")
    expect(row).toHaveAttribute("aria-expanded", "true")
    expect(row).toHaveAttribute("aria-current", "true")
    expect(screen.getByLabelText("5 changed files, 1 in conflict")).toBeInTheDocument()
    expect(screen.getByTestId("repository-error-r")).toHaveAccessibleName(/server down/)
  })

  it("shows nothing for what is not there", () => {
    render(<RepositoryHeading id="r" label="Engine" count={0} open={false} onToggle={() => {}} />)
    expect(screen.getByTestId("repository-row-r")).toHaveTextContent(/^Engine$/)
    expect(screen.queryByTestId("repository-error-r")).not.toBeInTheDocument()
  })

  it("keeps its menu apart from what opens it", () => {
    const onToggle = jest.fn()
    render(
      <RepositoryHeading
        id="r"
        label="Engine"
        count={0}
        open={false}
        onToggle={onToggle}
        menu={<button data-testid="menu" />}
      />
    )
    fireEvent.click(screen.getByTestId("menu"))
    expect(onToggle).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId("repository-row-r"))
    expect(onToggle).toHaveBeenCalled()
  })
})
