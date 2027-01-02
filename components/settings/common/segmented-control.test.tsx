import { render, screen, fireEvent } from "@testing-library/react"

import { SegmentedControl, type SegmentedOption } from "./segmented-control"

type Depth = "basic" | "advanced" | "deep"

const OPTIONS: SegmentedOption<Depth>[] = [
  { value: "basic", label: "Basic", description: "Fast" },
  { value: "advanced", label: "Advanced", description: "Balanced" },
  { value: "deep", label: "Deep", description: "Thorough" },
]

describe("SegmentedControl", () => {
  it("renders every option label (inline variant)", () => {
    render(
      <SegmentedControl<Depth>
        value="basic"
        onValueChange={jest.fn()}
        options={OPTIONS}
        aria-label="depth"
      />
    )
    expect(screen.getByText("Basic")).toBeInTheDocument()
    expect(screen.getByText("Advanced")).toBeInTheDocument()
    expect(screen.getByText("Deep")).toBeInTheDocument()
  })

  it("calls onValueChange with the clicked value", () => {
    const onValueChange = jest.fn()
    render(
      <SegmentedControl<Depth> value="basic" onValueChange={onValueChange} options={OPTIONS} />
    )
    fireEvent.click(screen.getByText("Deep"))
    expect(onValueChange).toHaveBeenCalledWith("deep")
  })

  it("ignores deselection of the active item (keeps radio semantics)", () => {
    const onValueChange = jest.fn()
    render(
      <SegmentedControl<Depth> value="basic" onValueChange={onValueChange} options={OPTIONS} />
    )
    // Re-clicking the selected item: Radix emits "" which must be swallowed.
    fireEvent.click(screen.getByText("Basic"))
    expect(onValueChange).not.toHaveBeenCalledWith("")
  })

  it.each(["inline", "cards", "track", "chips"] as const)(
    "marks none of them for null and still takes a choice (%s)",
    (variant) => {
      const onValueChange = jest.fn()
      render(
        <SegmentedControl<Depth>
          value={null}
          variant={variant}
          onValueChange={onValueChange}
          options={OPTIONS}
        />
      )
      for (const item of screen.getAllByRole("radio")) expect(item).not.toBeChecked()
      fireEvent.click(screen.getByText("Basic"))
      expect(onValueChange).toHaveBeenCalledWith("basic")
    }
  )

  it("renders descriptions in the cards variant", () => {
    render(
      <SegmentedControl<Depth>
        value="advanced"
        onValueChange={jest.fn()}
        options={OPTIONS}
        variant="cards"
      />
    )
    expect(screen.getByText("Thorough")).toBeInTheDocument()
    // The active item exposes aria pressed state.
    expect(screen.getByRole("radio", { name: "Advanced" })).toHaveAttribute("data-state", "on")
  })

  it("disables every item when disabled", () => {
    render(
      <SegmentedControl<Depth> value="basic" onValueChange={jest.fn()} options={OPTIONS} disabled />
    )
    screen.getAllByRole("radio").forEach((item) => {
      expect(item).toBeDisabled()
    })
  })

  it.each(["track", "chips"] as const)("marks the choice without a loud fill (%s)", (variant) => {
    const onValueChange = jest.fn()
    render(
      <SegmentedControl<Depth>
        value="basic"
        onValueChange={onValueChange}
        options={OPTIONS}
        variant={variant}
      />
    )
    const chosen = screen.getByRole("radio", { name: "Basic" })
    expect(chosen).toBeChecked()
    expect(chosen.className).not.toContain("bg-primary")
    fireEvent.click(screen.getByRole("radio", { name: "Deep" }))
    expect(onValueChange).toHaveBeenCalledWith("deep")
  })

  it("names an option for a screen reader when its label is not enough", () => {
    render(
      <SegmentedControl<Depth>
        value="basic"
        onValueChange={jest.fn()}
        options={[{ value: "basic", label: "Nord", ariaLabel: "Light mode: Nord" }]}
        variant="track"
      />
    )
    expect(screen.getByRole("radio", { name: "Light mode: Nord" })).toHaveTextContent("Nord")
  })
})
