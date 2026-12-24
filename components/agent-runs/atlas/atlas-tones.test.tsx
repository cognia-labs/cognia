/** @jest-environment jsdom */
import { render, screen } from "@testing-library/react"

import { ATLAS_TASK_STATES } from "@/lib/execution/atlas/model"
import { initialOf, MemberAvatar, memberColor, TASK_ICONS, TaskStateLabel } from "./atlas-tones"

it("no two states share an icon, so colour is never the only difference", () => {
  expect(new Set(ATLAS_TASK_STATES.map((state) => TASK_ICONS[state])).size).toBe(
    ATLAS_TASK_STATES.length
  )
})

it("a state is written out beside its icon", () => {
  render(<TaskStateLabel state="failed" label="Failed" />)
  expect(screen.getByText("Failed")).toBeInTheDocument()
})

it("a member keeps one colour, and an initial that is a whole character", () => {
  expect(memberColor(1)).toBe(memberColor(9))
  expect(memberColor(0)).not.toBe(memberColor(1))
  expect(["  lead", "测试员", "🛠 Tools", " "].map(initialOf)).toEqual(["L", "测", "🛠", "?"])
  const { container } = render(<MemberAvatar name="Tester" index={1} state="working" />)
  expect(container.firstElementChild).toHaveAttribute("aria-hidden", "true")
  expect(container).toHaveTextContent("T")
})

/** WCAG AA for the white initial on it. */
it("every member colour carries a white letter", () => {
  const channel = (value: number) =>
    value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  for (let index = 0; index < 8; index += 1) {
    const [r, g, b] = memberColor(index)
      .match(/[0-9a-f]{2}/g)!
      .map((part) => channel(parseInt(part, 16) / 255))
    expect(1.05 / (0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05)).toBeGreaterThanOrEqual(4.5)
  }
})
