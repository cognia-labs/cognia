import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import type { ProjectEnvironment } from "@cognia/plugin-contract/types/project-environment"

import { ProjectEnvironmentNextDefault } from "./project-environment-next-default"

const candidates = [{ id: "none", name: "Other" }] as ProjectEnvironment[]

function open() {
  const onChoose = jest.fn()
  const onCancel = jest.fn()
  render(
    <ProjectEnvironmentNextDefault
      open
      name="Tools"
      candidates={candidates}
      onChoose={onChoose}
      onCancel={onCancel}
    />
  )
  return { onChoose, onCancel, user: userEvent.setup() }
}

it("proposes no default, and says so when that is confirmed", async () => {
  const { onChoose, user } = open()
  expect(screen.getByText(/“Tools” is this workspace's default/)).toBeInTheDocument()
  await user.click(screen.getByRole("button", { name: "Continue" }))
  expect(onChoose).toHaveBeenCalledWith(null)
})

it("gives the picked environment, whatever its id", async () => {
  const { onChoose, user } = open()
  await user.click(screen.getByRole("combobox"))
  await user.click(await screen.findByRole("option", { name: "Other" }))
  await user.click(screen.getByRole("button", { name: "Continue" }))
  expect(onChoose).toHaveBeenCalledWith("none")
})

it("chooses nothing when it is cancelled", async () => {
  const { onChoose, onCancel, user } = open()
  await user.click(screen.getByRole("button", { name: "Cancel" }))
  expect(onCancel).toHaveBeenCalled()
  expect(onChoose).not.toHaveBeenCalled()
})

it("forgets a pick that was cancelled before it asks again", async () => {
  const onChoose = jest.fn()
  const ask = (open: boolean, name: string, others: ProjectEnvironment[]) => (
    <ProjectEnvironmentNextDefault
      open={open}
      name={name}
      candidates={others}
      onChoose={onChoose}
      onCancel={jest.fn()}
    />
  )
  const { rerender } = render(ask(true, "Tools", candidates))
  await userEvent.click(screen.getByRole("combobox"))
  await userEvent.click(await screen.findByRole("option", { name: "Other" }))
  rerender(ask(false, "Tools", candidates))
  rerender(ask(true, "Other", []))
  await userEvent.click(screen.getByRole("button", { name: "Continue" }))
  expect(onChoose).toHaveBeenCalledWith(null)
})
