/**
 * @jest-environment jsdom
 */

import { fireEvent, render, screen } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, params?: Record<string, unknown>) =>
    params ? `${key}:${JSON.stringify(params)}` : key,
}))

import { ItemMultiSelect } from "./item-multi-select"

describe("ItemMultiSelect", () => {
  const items = [
    { id: "a", name: "Alpha", description: "First" },
    { id: "b", name: "Beta", description: "Second" },
  ]

  it("toggles selection order on click", () => {
    const onChange = jest.fn()
    render(<ItemMultiSelect label="Skills" items={items} selectedIds={["a"]} onChange={onChange} />)
    fireEvent.click(screen.getByRole("button", { name: "Beta" }))
    expect(onChange).toHaveBeenCalledWith(["a", "b"])
    fireEvent.click(screen.getByRole("button", { name: "#1 Alpha" }))
    expect(onChange).toHaveBeenCalledWith([])
  })

  it("reorders selected items via up/down controls", () => {
    const onChange = jest.fn()
    render(
      <ItemMultiSelect label="Skills" items={items} selectedIds={["a", "b"]} onChange={onChange} />
    )
    fireEvent.click(screen.getByRole("button", { name: 'moveUp:{"name":"Beta"}' }))
    expect(onChange).toHaveBeenCalledWith(["b", "a"])
  })
})
