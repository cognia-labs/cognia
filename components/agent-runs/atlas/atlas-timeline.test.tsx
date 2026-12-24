/** @jest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react"

import { atlasApprovalFixture, atlasSourceFixture, minute, WithAtlas } from "./atlas-fixture"
import AtlasTimeline from "./atlas-timeline"

const onSelect = jest.fn()
type Props = Partial<React.ComponentProps<typeof AtlasTimeline>>
const timeline = (
  props: Props = {},
  { at, source, approvals }: Omit<React.ComponentProps<typeof WithAtlas>, "children"> = {}
) =>
  render(
    <WithAtlas at={at} source={source} approvals={approvals}>
      {(view) => <AtlasTimeline {...view} onSelect={onSelect} {...props} />}
    </WithAtlas>
  )
const ended = (patch = {}) => {
  const source = atlasSourceFixture()
  return {
    ...source,
    run: { ...source.run, completedAt: minute(10), updatedAt: minute(10) },
    ...patch,
  }
}

it("a start ends where it ended, and tokens are written on it when asked", () => {
  timeline({ showTokens: true }, { source: ended() })
  const [first, second] = [/start 1, failed/, /start 2, finished/].map((name) =>
    screen.getByRole("button", { name })
  )
  expect(first.style.left).toBe("10%")
  expect(first.style.width).toBe("20%")
  expect(second).toHaveTextContent("2.1K")
  fireEvent.click(first)
  expect(onSelect).toHaveBeenLastCalledWith({ kind: "task", id: "t1" })
  fireEvent.click(screen.getByRole("button", { name: /Tester$/ }))
  expect(onSelect).toHaveBeenLastCalledWith({ kind: "member", id: "qa" })
})

it("shows waiting for a person and what a person did, above the lanes", () => {
  const source = ended()
  timeline(
    {},
    {
      approvals: [{ ...atlasApprovalFixture, status: "approved", resolvedAt: minute(9.5) }],
      source: ended({
        events: [
          ...source.events,
          { kind: "control", sequence: 99, at: minute(9), action: "pause" },
        ],
      }),
    }
  )
  expect(screen.getByRole("img", { name: /^Waited for a person/ }).style.left).toBe("90%")
  expect(screen.getByRole("img", { name: /The run was paused/ })).toBeInTheDocument()
})

it("draws nothing after the moment of a replay", () => {
  timeline({}, { at: minute(2), source: ended() })
  expect(screen.getByRole("button", { name: /start 1, since/ }).style.width).toBe("10%")
  expect(screen.queryByRole("button", { name: /start 2/ })).not.toBeInTheDocument()
  expect(screen.queryByRole("button", { name: /Renderer/ })).not.toBeInTheDocument()
})

it("dims what a filter leaves out", () => {
  timeline({ kept: new Set(["t2"]) })
  expect(screen.getByRole("button", { name: /start 2, finished/ })).toHaveClass("opacity-30")
  expect(screen.getByRole("button", { name: /^Fix the font/ })).not.toHaveClass("opacity-30")
})

it("says so while nobody has started", () => {
  timeline({}, { source: atlasSourceFixture({ events: [], attempts: [] }) })
  expect(screen.getByText(/Nobody has/)).toBeInTheDocument()
})
