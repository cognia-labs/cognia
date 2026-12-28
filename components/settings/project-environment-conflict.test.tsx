import { render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import type { ProjectEnvironment } from "@cognia/plugin-contract/types/project-environment"

import { ProjectEnvironmentConflict } from "./project-environment-conflict"

const saved = {
  id: "env",
  projectId: "app",
  name: "Saved name",
  isEnabled: true,
  setupScript: { default: "pnpm install" },
  actions: [],
  variables: {},
  keyringReferences: [],
  revision: 4,
  createdAt: 1,
  updatedAt: 4,
} as ProjectEnvironment

it("lists each differing part with its saved value, and takes over the one that is picked", async () => {
  const onTakeSaved = jest.fn()
  render(
    <ProjectEnvironmentConflict
      saved={saved}
      fields={["name", "setupScript"]}
      onTakeSaved={onTakeSaved}
    />
  )
  const [name, setup] = screen.getAllByRole("listitem")
  expect(name).toHaveTextContent("Saved name")
  expect(setup).toHaveTextContent("pnpm install")
  await userEvent.click(within(setup!).getByRole("button"))
  expect(onTakeSaved.mock.calls).toEqual([["setupScript"]])
})

it("has nothing to take over from a deleted one", () => {
  render(<ProjectEnvironmentConflict saved={null} fields={["name"]} onTakeSaved={jest.fn()} />)
  expect(screen.getByText("Somebody deleted this environment meanwhile")).toBeInTheDocument()
  expect(screen.queryByRole("button")).not.toBeInTheDocument()
})
