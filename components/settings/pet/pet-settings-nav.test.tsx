import { fireEvent, render, screen } from "@testing-library/react"
import { PET_SETTINGS_PANES } from "@/lib/pet/settings-panes"
import { PET_SETTINGS_NAV_GROUPS, PetSettingsNav } from "./pet-settings-nav"

describe("PetSettingsNav", () => {
  it("lists every pane once, in the panes' own order", () => {
    expect(PET_SETTINGS_NAV_GROUPS.flatMap((group) => group.items.map((item) => item.id))).toEqual([
      ...PET_SETTINGS_PANES,
    ])
  })

  it("labels each pane and reports a pick", () => {
    const onSelect = jest.fn()
    render(<PetSettingsNav activeId="appearance" onSelect={onSelect} idPrefix="pet" />)
    expect(screen.getByText("Appearance")).toBeInTheDocument()
    expect(screen.getByText("The figure on your desktop and its card")).toBeInTheDocument()
    expect(screen.getByText("The agent that is your pet, and its conversation")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("pet-nav-item-pet"))
    expect(onSelect).toHaveBeenCalledWith("pet")
    fireEvent.click(screen.getByTestId("pet-nav-item-dnd"))
    expect(onSelect).toHaveBeenCalledWith("dnd")
  })
})
