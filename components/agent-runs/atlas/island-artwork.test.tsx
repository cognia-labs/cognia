/** @jest-environment jsdom */
import { render } from "@testing-library/react"

import { buildingFor, ISLAND_BUILDINGS, IslandArtwork } from "./island-artwork"

it("draws every building and the island once, hidden from readers", () => {
  const { container } = render(<IslandArtwork />)
  expect(container.firstElementChild).toHaveAttribute("aria-hidden", "true")
  for (const id of ["atlas-island", ...ISLAND_BUILDINGS])
    expect(container.querySelectorAll(`#${id}`)).toHaveLength(1)
  for (const use of container.querySelectorAll("use"))
    expect(container.querySelector(use.getAttribute("href")!)).not.toBeNull()
})

it("starts at a lighthouse and ends in a harbour", () => {
  expect([0, 1, 2, 3].map((index) => buildingFor(index, 4))).toEqual([
    "atlas-lighthouse",
    "atlas-workshop",
    "atlas-observatory",
    "atlas-harbour",
  ])
  expect(buildingFor(0, 1)).toBe("atlas-lighthouse")
})
