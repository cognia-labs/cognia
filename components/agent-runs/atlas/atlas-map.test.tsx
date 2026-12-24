/** @jest-environment jsdom */
import { render, screen } from "@testing-library/react"

import { atlasSourceFixture, minute, WithAtlas } from "./atlas-fixture"
import AtlasMap, { arcBetween } from "./atlas-map"

const map = (props: Partial<React.ComponentProps<typeof AtlasMap>> = {}, at?: number) =>
  render(
    <WithAtlas at={at}>
      {(view) => (
        <AtlasMap
          {...view}
          width={900}
          height={520}
          wheelZooms={false}
          onSelect={jest.fn()}
          {...props}
        />
      )}
    </WithAtlas>
  )
const place = (name: RegExp) =>
  screen.getByRole("button", { name }).closest<HTMLElement>(".react-flow__node")!.style.transform

it("draws routes between stages, to the docks, and what was just said or handed over", () => {
  const { container } = map({}, minute(8))
  const ids = [...container.querySelectorAll(".react-flow__edge")].map((edge) =>
    edge.getAttribute("data-id")
  )
  expect(ids.filter((id) => id?.startsWith("route:"))).toHaveLength(2)
  expect(ids.filter((id) => id?.startsWith("dock:"))).toHaveLength(2)
  expect(ids.filter((id) => id?.startsWith("link:"))).not.toHaveLength(0)
})

it("islands stay where they are while members move between them", () => {
  const first = map({}, minute(1))
  expect(screen.getByText("Without a task")).toBeInTheDocument()
  const [island, apart, lead] = [/^Verify:/, /^Renderer:/, /^Lead:/].map(place)
  first.unmount()
  map()
  expect(place(/^Verify:/)).toBe(island)
  expect(place(/^Lead:/)).toBe(lead)
  expect(place(/^Renderer:/)).not.toBe(apart)
})

it("dims the stages and members a filter leaves out", () => {
  map({ kept: new Set(["t1"]) })
  expect(screen.getByRole("button", { name: /^Reproduce:/ })).not.toHaveClass("opacity-35")
  expect(screen.getByRole("button", { name: /^Fix:/ })).toHaveClass("opacity-35")
  expect(screen.getByRole("button", { name: /^Renderer/ })).toHaveClass("opacity-35")
})

it("stands with no docks and no tasks", () => {
  render(
    <WithAtlas source={atlasSourceFixture({ events: [], attempts: [], docks: [] })}>
      {(view) => (
        <AtlasMap {...view} width={320} height={520} wheelZooms={false} onSelect={jest.fn()} />
      )}
    </WithAtlas>
  )
  expect(screen.getByTestId("atlas-map")).toBeInTheDocument()
})

it("lines stop short of what they join, however close it is", () => {
  const points = (path: string) => path.match(/-?[\d.]+/g)!.map(Number)
  const [x1, y1, , , x2, y2] = points(
    arcBetween({ from: { x: 0, y: 0 }, to: { x: 200, y: 0 }, gap: 50 })
  )
  expect([x1, y1, x2, y2]).toEqual([50, 0, 150, 0])
  const near = points(arcBetween({ from: { x: 0, y: 0 }, to: { x: 50, y: 0 }, gap: 50 }))
  expect(near[0]).toBeLessThan(near[4])
  expect(arcBetween({ from: { x: 1, y: 1 }, to: { x: 1, y: 1 }, gap: 5 })).not.toMatch(/NaN/)
})

/** Without them React Flow finds nowhere to attach a line once it has measured the page. */
it("every island, member and dock has both of its anchors on the page", () => {
  const { container } = map()
  const nodes = [...container.querySelectorAll(".react-flow__node:not(.react-flow__node-apart)")]
  expect(nodes).toHaveLength(3 + 4 + 2)
  for (const node of nodes) {
    expect(node.querySelectorAll(".react-flow__handle.source")).toHaveLength(1)
    expect(node.querySelectorAll(".react-flow__handle.target")).toHaveLength(1)
  }
})
