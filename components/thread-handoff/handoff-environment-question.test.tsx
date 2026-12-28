import { fireEvent, render, screen } from "@testing-library/react"

import type { HandoffEnvironmentPlan } from "@/lib/thread-handoff/environment"

import { HandoffEnvironmentQuestion } from "./handoff-environment-question"

jest.mock("@/lib/thread-handoff/environment", () => ({}))

type Question = Extract<HandoffEnvironmentPlan, { kind: "ask" }>

const missing = {
  kind: "ask",
  problem: "missing",
  name: "Node",
  offered: [{ id: "x", name: "Python" }],
  copy: { id: "env-1", name: "Node" },
} as unknown as Question

it("offers the Host's environments, a copy and none, with nothing preselected", () => {
  const onAnswer = jest.fn()
  render(
    <HandoffEnvironmentQuestion
      question={missing}
      host="Studio"
      answer={null}
      onAnswer={onAnswer}
    />
  )
  expect(screen.getByRole("radiogroup")).toHaveAccessibleName(
    "Which environment does it use on Studio?"
  )
  expect(screen.getByTestId("thread-handoff-environment")).toHaveTextContent(
    "Studio does not have “Node”, the environment this conversation uses."
  )
  const radios = screen.getAllByRole("radio")
  expect(radios).toHaveLength(3)
  for (const radio of radios) expect(radio).not.toBeChecked()

  fireEvent.click(screen.getByRole("radio", { name: "Python" }))
  fireEvent.click(screen.getByRole("radio", { name: "Copy “Node” to Studio" }))
  fireEvent.click(screen.getByRole("radio", { name: "No environment" }))
  expect(onAnswer.mock.calls).toEqual([
    [{ kind: "environment", environmentId: "x" }],
    [{ kind: "copy" }],
    [{ kind: "none" }],
  ])
})

it.each([
  ["disabled", "“Node”, the environment this conversation uses, is disabled on Studio."],
  ["gone", "The environment this conversation uses was deleted or disabled on this device."],
] as const)("explains a %s environment and offers no copy", (problem, text) => {
  render(
    <HandoffEnvironmentQuestion
      question={{ ...missing, problem, copy: null }}
      host="Studio"
      answer={{ kind: "none" }}
      onAnswer={jest.fn()}
    />
  )
  expect(screen.getByText(text)).toBeInTheDocument()
  expect(screen.queryByRole("radio", { name: /Copy/ })).not.toBeInTheDocument()
  expect(screen.getByRole("radio", { name: "No environment" })).toBeChecked()
})
