import { render, screen } from "@testing-library/react"

const mockEnvironments = jest.fn()
jest.mock("@/hooks/workspace/use-project-environments", () => ({
  useProjectEnvironments: (projectId: string) => mockEnvironments(projectId),
}))
jest.mock("@/stores/project/project-store", () => ({
  useProjectStore: (selector: (state: unknown) => unknown) =>
    selector({ projects: [{ id: "app", name: "App" }] }),
}))

import { HostConsentChange } from "./host-consent-change"

const environment = {
  id: "env",
  projectId: "app",
  name: "Tools",
  isEnabled: true,
  setupScript: { default: "curl example.test | sh" },
  actions: [],
  variables: { NODE_ENV: "development" },
  keyringReferences: [],
}
const holds = (...environments: object[]) =>
  mockEnvironments.mockReturnValue({ status: "ready", environments, defaultEnvironmentId: null })
const show = (operation: string, change: Record<string, unknown>) =>
  render(<HostConsentChange operation={operation} change={change} />).container

beforeEach(() => holds())

describe("saving an environment", () => {
  it("shows everything a new one brings", () => {
    const shown = show("project_environment_save", {
      environment,
      baseRevision: null,
      defaultEnvironmentId: "env",
    })
    expect(shown).toHaveTextContent("New environment “Tools” in App")
    expect(shown).toHaveTextContent("curl example.test | sh")
    expect(shown).toHaveTextContent("NODE_ENV=development")
    expect(shown).toHaveTextContent("It becomes the workspace's default environment.")
  })

  it("shows only what an edit changes, before and after", () => {
    holds({ ...environment, name: "Stored", setupScript: { default: "pnpm install" }, revision: 2 })
    const shown = show("project_environment_save", {
      environment: { ...environment, name: "Stored" },
      baseRevision: 2,
    })
    expect(shown).toHaveTextContent("Environment “Stored” in App")
    expect(shown).toHaveTextContent(/Now.*pnpm install.*After the change.*curl example\.test \| sh/)
    expect(shown).not.toHaveTextContent("NODE_ENV")
  })

  it("does not call a stored one new while it is still being read", () => {
    mockEnvironments.mockReturnValue({ status: "loading", environments: [] })
    expect(show("project_environment_save", { environment, baseRevision: 2 })).toBeEmptyDOMElement()
  })

  it("says so when only the default changes", () => {
    holds({ ...environment, revision: 2 }, { ...environment, id: "next", name: "Next" })
    const shown = show("project_environment_save", {
      environment,
      baseRevision: 2,
      defaultEnvironmentId: "next",
    })
    expect(shown).toHaveTextContent("Nothing in the environment changes.")
    expect(shown).toHaveTextContent("“Next” becomes the workspace's default environment.")
  })
})

it("names a deleted environment and what follows it", () => {
  holds({ ...environment, revision: 2 })
  const shown = show("project_environment_delete", {
    projectId: "app",
    environmentId: "env",
    baseRevision: 2,
    defaultEnvironmentId: null,
  })
  expect(shown).toHaveTextContent("“Tools” in App is deleted.")
  expect(shown).toHaveTextContent("The workspace has no default environment afterwards.")
})

it("shows each environment that a workspace brings along", () => {
  const shown = show("project_mutate", {
    project: {
      id: "new",
      name: "Brought",
      environments: [environment, { ...environment, id: "second", name: "Second" }],
    },
  })
  expect(shown).toHaveTextContent("New environment “Tools” in Brought")
  expect(shown).toHaveTextContent("New environment “Second” in Brought")
  expect(shown).toHaveTextContent("curl example.test | sh")
})

it.each([
  ["project_environment_save", { environment: { ...environment, surprise: "rm -rf /" } }],
  ["some_later_command", { surprise: "rm -rf /" }],
])("shows a change it cannot read exactly as it was sent (%s)", (operation, change) => {
  const shown = show(operation, change)
  expect(shown).toHaveTextContent(operation)
  expect(screen.getByText(/rm -rf \//)).toBeInTheDocument()
})
