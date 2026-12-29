/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

import { RegionPickerToolbar } from "./region-picker-toolbar"

describe("RegionPickerToolbar", () => {
  it("offers the image, reselect and cancel, and the reference only for a snap", () => {
    const onAction = jest.fn()
    const { rerender } = render(
      <RegionPickerToolbar
        primary="image"
        referenceTarget={null}
        busy={null}
        error={null}
        onAction={onAction}
      />
    )
    expect(screen.getByRole("toolbar", { name: "toolbar.label" })).toBeInTheDocument()
    expect(screen.queryByText("toolbar.addElementReference")).toBeNull()
    expect(screen.queryByText("toolbar.addWindowReference")).toBeNull()

    fireEvent.click(screen.getByText("toolbar.addImage"))
    fireEvent.click(screen.getByRole("button", { name: "toolbar.reselect" }))
    fireEvent.click(screen.getByRole("button", { name: "toolbar.cancel" }))
    expect(onAction.mock.calls.map(([action]) => action)).toEqual(["image", "reselect", "cancel"])

    rerender(
      <RegionPickerToolbar
        primary="image"
        referenceTarget="element"
        busy={null}
        error={null}
        onAction={onAction}
      />
    )
    fireEvent.click(screen.getByText("toolbar.addElementReference"))
    expect(onAction).toHaveBeenLastCalledWith("elementRef")

    rerender(
      <RegionPickerToolbar
        primary="image"
        referenceTarget="window"
        busy={null}
        error={null}
        onAction={onAction}
      />
    )
    expect(screen.getByText("toolbar.addWindowReference")).toBeInTheDocument()
  })

  it("hands over the area instead of the image when that is what is asked", () => {
    const onAction = jest.fn()
    render(
      <RegionPickerToolbar
        primary="area"
        referenceTarget={null}
        busy={null}
        error={null}
        onAction={onAction}
      />
    )
    expect(screen.queryByText("toolbar.addImage")).toBeNull()
    fireEvent.click(screen.getByText("toolbar.useArea"))
    expect(onAction).toHaveBeenCalledWith("area")
  })

  it("locks everything but cancel while a confirmation runs", () => {
    render(
      <RegionPickerToolbar
        primary="image"
        referenceTarget="element"
        busy="image"
        error={null}
        onAction={jest.fn()}
      />
    )
    expect(screen.getByText("toolbar.addImage").closest("button")).toBeDisabled()
    expect(screen.getByText("toolbar.addElementReference").closest("button")).toBeDisabled()
    expect(screen.getByRole("button", { name: "toolbar.reselect" })).toBeDisabled()
    expect(screen.getByRole("button", { name: "toolbar.cancel" })).toBeEnabled()
  })

  it("explains a refusal the user can act on, and falls back to a generic message", () => {
    const { rerender } = render(
      <RegionPickerToolbar
        primary="image"
        referenceTarget={null}
        busy={null}
        error="targetChanged"
        onAction={jest.fn()}
      />
    )
    expect(screen.getByRole("alert")).toHaveTextContent("errors.targetChanged")
    rerender(
      <RegionPickerToolbar
        primary="image"
        referenceTarget={null}
        busy={null}
        error="captureFailed"
        onAction={jest.fn()}
      />
    )
    expect(screen.getByRole("alert")).toHaveTextContent("errors.generic")
  })

  it("keeps a press on the strip from reaching the frozen display", () => {
    const outer = jest.fn()
    render(
      <div onPointerDown={outer}>
        <RegionPickerToolbar
          primary="image"
          referenceTarget={null}
          busy={null}
          error={null}
          onAction={jest.fn()}
        />
      </div>
    )
    fireEvent.pointerDown(screen.getByText("toolbar.addImage"))
    expect(outer).not.toHaveBeenCalled()
  })
})
