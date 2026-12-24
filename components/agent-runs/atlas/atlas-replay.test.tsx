/** @jest-environment jsdom */
import { act, fireEvent, render, screen } from "@testing-library/react"
import { useState } from "react"

import { buildAtlas } from "@/lib/execution/atlas/model"
import { atlasSourceFixture } from "./atlas-fixture"
import { AtlasReplay } from "./atlas-replay"

const atlas = buildAtlas({ source: atlasSourceFixture() })
const { moments } = atlas
const seen: (number | undefined)[] = []

function Replay({
  running = true,
  from = atlas,
  start,
}: {
  running?: boolean
  from?: typeof atlas
  start?: number
}) {
  const [moment, setMoment] = useState<number | undefined>(start)
  return (
    <AtlasReplay
      atlas={from}
      moment={moment}
      onMoment={(next) => {
        seen.push(next)
        setMoment(next)
      }}
      clock={(at) => `at ${at}`}
      running={running}
    />
  )
}
const slider = () => screen.getByRole("slider", { name: "Replay" })

beforeEach(() => {
  jest.useFakeTimers()
  seen.length = 0
})
afterEach(() => jest.useRealTimers())

it("plays every moment in order, then rests in the present", () => {
  render(<Replay />)
  fireEvent.click(screen.getByRole("button", { name: "Play from the start" }))
  for (let step = 0; step < moments.length + 2; step += 1) act(() => jest.advanceTimersByTime(700))
  expect(seen).toEqual([...moments.slice(0, -1), undefined])
  expect(screen.getByRole("button", { name: "Play from the start" })).toBeInTheDocument()
})

it("pauses where it is, and goes on from there", () => {
  render(<Replay start={moments[1]} />)
  fireEvent.click(screen.getByRole("button", { name: "Play from the start" }))
  act(() => jest.advanceTimersByTime(700))
  fireEvent.click(screen.getByRole("button", { name: "Pause the replay" }))
  act(() => jest.advanceTimersByTime(7_000))
  expect(seen).toEqual([moments[2]])
})

it("moving the slider stops the playing, and its end is the present", () => {
  render(<Replay />)
  fireEvent.click(screen.getByRole("button", { name: "Play from the start" }))
  fireEvent.change(slider(), { target: { value: "2" } })
  act(() => jest.advanceTimersByTime(7_000))
  expect(slider()).toHaveAttribute("aria-valuetext", `at ${moments[2]}`)
  fireEvent.change(slider(), { target: { value: String(moments.length - 1) } })
  expect(slider()).toHaveAttribute("aria-valuetext", "Now")
})

it("a run that ended goes back to its end, not to now", () => {
  render(<Replay running={false} start={moments[0]} />)
  fireEvent.click(screen.getByRole("button", { name: "Back to the end" }))
  expect(slider()).toHaveAttribute("aria-valuetext", "The end")
})

it("is not offered when there is nothing to step through", () => {
  const { container } = render(
    <Replay
      from={buildAtlas({ source: atlasSourceFixture({ events: [], attempts: [], docks: [] }) })}
    />
  )
  expect(container).toBeEmptyDOMElement()
})
