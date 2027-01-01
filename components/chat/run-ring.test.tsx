/**
 * @jest-environment jsdom
 */
import { render, screen } from "@testing-library/react"

import { RunRing, type RunRingState } from "./run-ring"

const arcOf = (ring: Element) => ring.querySelectorAll("circle")[1]!

test("draws each state in a shape of its own, not only a colour", () => {
  const states: RunRingState[] = ["running", "waiting", "failed"]
  const { container } = render(
    <>
      {states.map((state) => (
        <RunRing key={state} state={state} />
      ))}
    </>
  )
  const dashes = states.map((state) =>
    arcOf(container.querySelector(`[data-run-ring="${state}"]`)!).getAttribute("stroke-dasharray")
  )
  expect(new Set(dashes).size).toBe(states.length)
})

test("turns only while running, and stands still under reduced motion", () => {
  const { container, rerender } = render(<RunRing state="running" />)
  expect(container.firstElementChild).toHaveClass("animate-spin", "motion-reduce:animate-none")
  rerender(<RunRing state="waiting" />)
  expect(container.firstElementChild).not.toHaveClass("animate-spin")
})

test("is decorative until it is given a name", () => {
  const { container, rerender } = render(<RunRing state="failed" />)
  expect(container.firstElementChild).toHaveAttribute("aria-hidden", "true")
  expect(screen.queryByRole("img")).toBeNull()
  rerender(<RunRing state="failed" label="Last turn failed" />)
  expect(screen.getByRole("img", { name: "Last turn failed" })).not.toHaveAttribute("aria-hidden")
})
