/** @jest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react"

import { AtlasCanvas, placedNode } from "./atlas-canvas"

const node = placedNode({
  id: "a",
  type: "button",
  position: { x: 10, y: 20 },
  width: 100,
  height: 40,
  data: { onSelect: jest.fn() },
})
const NODE_TYPES = {
  button: ({ data }: { data: Record<string, unknown> }) => (
    <button type="button" onClick={data.onSelect as () => void}>
      Task
    </button>
  ),
}
const canvas = (nodes = [node]) => (
  <AtlasCanvas
    label="Map"
    nodes={nodes}
    edges={[{ id: "a→b", source: "a", target: "b" }]}
    nodeTypes={NODE_TYPES}
    fitKey="1"
    wheelZooms={false}
  />
)

it("draws a node before it was ever measured, with anchors at its sides", () => {
  expect(node.handles).toEqual([
    expect.objectContaining({ type: "source", x: 100, y: 20 }),
    expect.objectContaining({ type: "target", x: 0, y: 20 }),
  ])
  const { container } = render(canvas([node, { ...node, id: "b", position: { x: 300, y: 20 } }]))
  expect(screen.getAllByRole("button", { name: "Task" })).toHaveLength(2)
  expect(container.querySelector(".react-flow__edge-path")).toHaveAttribute("d")
})

it("leaves focus and activation to the buttons inside", () => {
  const { container } = render(canvas())
  fireEvent.click(screen.getByRole("button", { name: "Task" }))
  expect(node.data.onSelect).toHaveBeenCalled()
  expect(container.querySelector(".react-flow__node")).not.toHaveAttribute("tabindex")
  for (const name of ["Zoom in", "Zoom out", "Show everything"])
    expect(screen.getByRole("button", { name })).toBeEnabled()
})
