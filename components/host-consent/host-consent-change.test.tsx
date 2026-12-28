import { render, screen } from "@testing-library/react"

jest.mock("@/stores/project/project-store", () => ({
  useProjectStore: (selector: (state: unknown) => unknown) =>
    selector({ projects: [{ id: "app", name: "App" }] }),
}))

import type { ProjectEnvironment } from "@cognia/plugin-contract/types/project-environment"

import { comparedWorkspace, HostConsentChange } from "./host-consent-change"

type Stored = Parameters<typeof HostConsentChange>[0]["stored"]
let stored: Stored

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
  (stored = { status: "ready", environments: environments as ProjectEnvironment[] })
const show = (operation: string, change: Record<string, unknown>) =>
  render(<HostConsentChange operation={operation} change={change} stored={stored} />).container

beforeEach(() => void holds())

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
    stored = { status: "loading", environments: [] }
    expect(show("project_environment_save", { environment, baseRevision: 2 })).toBeEmptyDOMElement()
  })

  it("shows all of an edit when the stored one cannot be read", () => {
    stored = { status: "error", environments: [] }
    const shown = show("project_environment_save", { environment, baseRevision: 2 })
    expect(shown).toHaveTextContent("Environment “Tools” in App")
    expect(shown).not.toHaveTextContent("New environment")
    expect(shown).toHaveTextContent("curl example.test | sh")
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

it("names the workspace that a change is shown against", () => {
  const { projectId } = environment
  const remove = { projectId, environmentId: "env", baseRevision: 2 }
  expect(comparedWorkspace("project_environment_save", { environment, baseRevision: 2 })).toBe(
    "app"
  )
  expect(comparedWorkspace("project_environment_delete", remove)).toBe("app")
  expect(comparedWorkspace("project_environment_save", { environment: {} })).toBeUndefined()
  expect(comparedWorkspace("project_mutate", { project: { id: "app" } })).toBeUndefined()
})
