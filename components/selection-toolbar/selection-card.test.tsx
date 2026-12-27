/**
 * @jest-environment jsdom
 */
import { createRef } from "react"
import { render, screen } from "@testing-library/react"

import { SelectionCard, selectionCardBounds } from "./selection-card"

const geometry = () => ({
  shellRef: createRef<HTMLDivElement>(),
  capsuleRef: createRef<HTMLDivElement>(),
  panelRef: createRef<HTMLElement>(),
  ghostRef: createRef<HTMLDivElement>(),
  placement: "above" as const,
  shown: true,
  remeasure: jest.fn(),
})

it("is limited by the screen and never by the window it decides the size of (ST35)", () => {
  expect(selectionCardBounds({ availWidth: 1440, availHeight: 900 })).toEqual({
    width: 520,
    maxHeight: 520,
  })
  expect(selectionCardBounds({ availWidth: 500, availHeight: 600 })).toEqual({
    width: 460,
    maxHeight: 420,
  })

  jest.spyOn(window.screen, "availWidth", "get").mockReturnValue(1440)
  jest.spyOn(window.screen, "availHeight", "get").mockReturnValue(900)
  render(
    <SelectionCard geometry={geometry()} label="Result">
      text
    </SelectionCard>
  )
  const card = screen.getByRole("dialog", { name: "Result" })
  expect(card).toHaveStyle({ maxWidth: "520px", maxHeight: "520px" })
  expect(card.className).not.toMatch(/\d(vh|vw)/)
})

it("can be measured, and takes the focus to its safe choice (ST43)", () => {
  const handles = geometry()
  render(
    <SelectionCard geometry={handles} role="alertdialog" label="Allow?">
      <button>Allow</button>
      <button data-card-focus="">Reject</button>
    </SelectionCard>
  )
  expect(screen.getByRole("button", { name: "Reject" })).toHaveFocus()
  expect(handles.capsuleRef.current).toContainElement(screen.getByRole("alertdialog"))
  expect(handles.shellRef.current).toContainElement(handles.capsuleRef.current)
})
