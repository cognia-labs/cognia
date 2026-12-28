/**
 * @jest-environment jsdom
 */

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars && Object.keys(vars).length > 0 ? `${key}:${JSON.stringify(vars)}` : key,
}))

import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import { STAGES } from "@/lib/skills/recording/state-machine"

import { RecorderStageHeader } from "./recorder-stage-header"

function renderHeader(props: Partial<React.ComponentProps<typeof RecorderStageHeader>> = {}) {
  const onSelect = jest.fn()
  render(
    <RecorderStageHeader
      current="review"
      furthest="generate"
      selectable={["review", "generate"]}
      onSelect={onSelect}
      {...props}
    />
  )
  return { onSelect }
}

describe("RecorderStageHeader", () => {
  it("always shows all five stages", () => {
    renderHeader()
    expect(screen.getAllByRole("button")).toHaveLength(STAGES.length)
    for (const stage of STAGES) {
      expect(
        screen.getByRole("button", { name: new RegExp(`stages\\.${stage}`) })
      ).toBeInTheDocument()
    }
  })

  it("marks the current stage for assistive technology", () => {
    renderHeader()
    const current = screen.getByRole("button", { name: /stages\.review/ })
    expect(current).toHaveAttribute("aria-current", "step")
    expect(screen.getByRole("button", { name: /stages\.setup/ })).not.toHaveAttribute(
      "aria-current"
    )
  })

  it("names the position in the flow on the list itself", () => {
    renderHeader()
    expect(
      screen.getByRole("list", { name: /stages\.stepOf.*"current":3.*"total":5/ })
    ).toBeInTheDocument()
  })

  it("goes to a stage there is something to see on, ahead or behind", async () => {
    const { onSelect } = renderHeader()
    await userEvent.click(screen.getByRole("button", { name: /stages\.generate/ }))
    expect(onSelect).toHaveBeenCalledWith("generate")
  })

  it("does not offer a stage there is nothing to see on", async () => {
    // Offering "Save" before there is anything to save is a lie about the flow,
    // and so is offering Setup while a recording is under review.
    const { onSelect } = renderHeader()
    for (const stage of ["save", "setup", "recording"]) {
      const button = screen.getByRole("button", { name: new RegExp(`stages\\.${stage}`) })
      expect(button).toBeDisabled()
      await userEvent.click(button)
    }
    expect(onSelect).not.toHaveBeenCalled()
  })

  it("refuses to re-select the current stage", () => {
    renderHeader()
    expect(screen.getByRole("button", { name: /stages\.review/ })).toBeDisabled()
  })

  it("ticks what is behind the recording, not what is behind the page", () => {
    // Looking back at the review does not undo the draft that was written.
    renderHeader({ furthest: "save", selectable: ["review", "generate", "save"] })
    const numbers = screen.getAllByRole("button").map((button) => button.textContent)
    expect(numbers).toEqual([
      "stages.setup",
      "stages.recording",
      "3stages.review",
      "stages.generate",
      "5stages.save",
    ])
  })

  it("puts the first stage as current at the start of the flow", () => {
    renderHeader({ current: "setup", furthest: "setup", selectable: ["setup"] })
    expect(screen.getByRole("button", { name: /stages\.setup/ })).toHaveAttribute(
      "aria-current",
      "step"
    )
    expect(screen.getByRole("list", { name: /"current":1/ })).toBeInTheDocument()
  })
})
