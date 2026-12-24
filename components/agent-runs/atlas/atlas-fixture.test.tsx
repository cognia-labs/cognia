/** @jest-environment jsdom */
import { render, screen } from "@testing-library/react"

import { atlasSourceFixture, minute, WithAtlas } from "./atlas-fixture"

it("is one record: numbered in order, and every attempt belongs to a known task", () => {
  const { events, cursor, attempts } = atlasSourceFixture()
  expect(events.map((event) => event.sequence)).toEqual(events.map((_, index) => index + 1))
  expect(events.map((event) => event.at)).toEqual(
    events.map((event) => event.at).sort((a, b) => a - b)
  )
  expect(cursor).toBe(events.length)
  expect(attempts.map((attempt) => attempt.taskId)).toEqual(["t1", "t2"])
})

it("hands a view the run as it stood", () => {
  const states = (at?: number) => (
    <WithAtlas at={at}>{({ frame }) => frame.tasks.map((task) => task.state).join(" ")}</WithAtlas>
  )
  const { container } = render(states())
  expect(container).toHaveTextContent("done running blocked")
  render(<p data-testid="then">{states(minute(2))}</p>)
  expect(screen.getByTestId("then")).toHaveTextContent("running blocked blocked")
})
