/** @jest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react"

import type { AtlasSelection } from "./atlas-view"
import { atlasSourceFixture, minute, WithAtlas } from "./atlas-fixture"
import AtlasGraph from "./atlas-graph"

const onSelect = jest.fn()
const room = { width: 1000, height: 520 }
const graph = (
  props: {
    selection?: AtlasSelection
    kept?: ReadonlySet<string>
    showTokens?: boolean
    width?: number
    height?: number
  } = {},
  at?: number
) =>
  render(
    <WithAtlas at={at}>
      {(view) => (
        <AtlasGraph {...view} {...room} wheelZooms={false} onSelect={onSelect} {...props} />
      )}
    </WithAtlas>
  )
const task = (name: RegExp) => screen.findByRole("button", { name })

it("draws every task and what it waits for", async () => {
  const { container } = graph({ showTokens: true })
  expect(await task(/^Reproduce the blank page: Done, Tester/)).toHaveTextContent("2.1K")
  fireEvent.click(await task(/^Run the export samples/))
  expect(onSelect).toHaveBeenCalledWith({ kind: "task", id: "t3" })
  expect(container.querySelectorAll(".react-flow__node .react-flow__handle")).toHaveLength(6)
  const paths = [...container.querySelectorAll<SVGPathElement>(".react-flow__edge-path")]
  expect(paths.map((path) => path.style.stroke)).toEqual([
    "var(--muted-foreground)",
    "var(--warning)",
  ])
})

it("folds what is finished, and unfolds it again", async () => {
  const source = atlasSourceFixture()
  const note = {
    id: "t4",
    title: "Note what was wrong",
    dependencies: ["t1"],
    status: "completed" as const,
    order: 3,
  }
  render(
    <WithAtlas
      source={{
        ...source,
        events: [
          ...source.events,
          {
            kind: "task_changed",
            sequence: 99,
            at: minute(9),
            payload: { change: "added", fields: [], task: note },
          },
        ],
      }}
    >
      {(view) => <AtlasGraph {...view} {...room} wheelZooms={false} onSelect={onSelect} />}
    </WithAtlas>
  )
  await task(/^Note/)
  fireEvent.click(screen.getByRole("button", { name: /^Hide .*finished/ }))
  // Finished too, but something still builds on it.
  expect(await task(/^Reproduce/)).toBeInTheDocument()
  expect(screen.queryByRole("button", { name: /^Note/ })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: /^Show .*finished/ }))
  expect(await task(/^Note/)).toBeInTheDocument()
})

it("dims what a filter leaves out", async () => {
  graph({ kept: new Set(["t2"]) })
  expect(await task(/^Fix/)).not.toHaveClass("opacity-35")
  expect(await task(/^Reproduce/)).toHaveClass("opacity-35")
})

it("keeps a task in its place through a replay", async () => {
  const place = async () =>
    (await task(/^Fix/)).closest<HTMLElement>(".react-flow__node")!.style.transform
  const now = graph()
  const before = await place()
  now.unmount()
  graph({}, minute(1))
  expect(await place()).toBe(before)
})

it("shows a run without tasks as an empty surface, not an endless wait", async () => {
  render(
    <WithAtlas source={atlasSourceFixture({ events: [], attempts: [] })}>
      {(view) => <AtlasGraph {...view} {...room} wheelZooms={false} onSelect={onSelect} />}
    </WithAtlas>
  )
  expect(await screen.findByTestId("atlas-graph")).toBeInTheDocument()
})

it("reads downwards where that draws the tasks larger", async () => {
  const place = async (name: RegExp) => {
    const style = (await task(name)).closest<HTMLElement>(".react-flow__node")!.style.transform
    const [x, y] = [...style.matchAll(/-?[\d.]+(?=px)/g)].map(Number)
    return { x, y }
  }
  const wide = graph()
  expect((await place(/^Fix/)).x).toBeGreaterThan((await place(/^Reproduce/)).x)
  wide.unmount()
  const narrow = graph({ width: 320, height: 440 })
  expect((await place(/^Fix/)).y).toBeGreaterThan((await place(/^Reproduce/)).y)
  expect((await place(/^Fix/)).x).toBe((await place(/^Reproduce/)).x)
  // The lines leave below and come in from above.
  expect(narrow.container.querySelectorAll(".react-flow__handle-bottom.source")).toHaveLength(3)
})
