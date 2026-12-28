import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import type {
  EnvironmentChoice,
  ProjectEnvironment,
} from "@cognia/plugin-contract/types/project-environment"

import { EnvironmentChoiceSelect } from "./environment-choice-select"

const environments = [
  { id: "tools", name: "Tools", isEnabled: true },
  { id: "old", name: "Old", isEnabled: false },
] as ProjectEnvironment[]

function select(value?: EnvironmentChoice, defaultEnvironmentId: string | null = "tools") {
  const onChange = jest.fn()
  render(
    <EnvironmentChoiceSelect
      environments={environments}
      defaultEnvironmentId={defaultEnvironmentId}
      value={value}
      onChange={onChange}
    />
  )
  return { onChange, trigger: screen.getByRole("combobox", { name: "Environment" }) }
}

it("offers the default by name, none, and what is enabled", async () => {
  const { onChange, trigger } = select()
  expect(trigger).toHaveTextContent("Default · Tools")
  await userEvent.click(trigger)
  expect((await screen.findAllByRole("option")).map((option) => option.textContent)).toEqual([
    "Default · Tools",
    "No environment",
    "Tools",
  ])
  await userEvent.click(screen.getByRole("option", { name: "Tools" }))
  expect(onChange).toHaveBeenCalledWith({ kind: "environment", environmentId: "tools" })
})

it("says only that it follows the default when the workspace has none", () => {
  expect(select(undefined, null).trigger).toHaveTextContent("Workspace default")
})

it.each([
  ["old", "Old (disabled)"],
  ["gone", "Deleted environment"],
])("still shows a choice that can no longer be used (%s)", async (environmentId, shown) => {
  const { trigger } = select({ kind: "environment", environmentId })
  expect(trigger).toHaveTextContent(shown)
  await userEvent.click(trigger)
  expect(await screen.findByRole("option", { name: shown })).toHaveAttribute(
    "aria-disabled",
    "true"
  )
})
