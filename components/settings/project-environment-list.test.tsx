import { act, fireEvent, render, screen } from "@testing-library/react"

import type {
  ProjectEnvironment,
  ProjectEnvironmentRun,
} from "@cognia/plugin-contract/types/project-environment"

const mockForecast = jest.fn()
jest.mock("@/hooks/sandbox/use-environment-forecast", () => ({
  useEnvironmentForecast: (...args: unknown[]) => mockForecast(...args),
}))

import { ProjectEnvironmentList } from "./project-environment-list"

function env(overrides: Partial<ProjectEnvironment> = {}): ProjectEnvironment {
  return {
    id: "env-1",
    projectId: "project-1",
    name: "Node",
    isEnabled: true,
    setupScript: { default: "" },
    actions: [],
    variables: {},
    keyringReferences: [],
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

function renderList(props: Partial<React.ComponentProps<typeof ProjectEnvironmentList>> = {}) {
  const onSelect = jest.fn()
  const onCreate = jest.fn()
  const onRetry = jest.fn()
  render(
    <ProjectEnvironmentList
      environments={[env()]}
      lastRuns={new Map()}
      host={{ here: false, name: "mac-mini" }}
      reachable
      status="ready"
      selectedId={null}
      defaultEnvironmentId={null}
      onSelect={onSelect}
      onCreate={onCreate}
      onRetry={onRetry}
      {...props}
    />
  )
  return { onSelect, onCreate, onRetry }
}

/** What the Host answers about each environment, by id. */
function answers(next: Record<string, object | undefined>) {
  mockForecast.mockImplementation(
    (_subject: string, request: { environment: { environmentId: string } } | null) => {
      const found = request && next[request.environment.environmentId]
      return { loading: false, refresh: jest.fn(), ...(found && { forecast: { next: found } }) }
    }
  )
}

describe("ProjectEnvironmentList", () => {
  beforeEach(() => answers({ "env-1": { kind: "off" } }))
  afterEach(() => {
    jest.useRealTimers()
  })

  it("marks the selected row and reports a pick", () => {
    const { onSelect } = renderList({
      environments: [env(), env({ id: "env-2", name: "Python" })],
      selectedId: "env-1",
    })
    expect(screen.getByTestId("project-environment-row-env-1")).toHaveAttribute(
      "aria-current",
      "true"
    )
    expect(screen.getByTestId("project-environment-row-env-2")).not.toHaveAttribute("aria-current")
    fireEvent.click(screen.getByTestId("project-environment-row-env-2"))
    expect(onSelect).toHaveBeenCalledWith("env-2")
  })

  it("says where each one runs as it is saved, which is the default, and which is off", () => {
    answers({
      "env-1": { kind: "off" },
      "env-2": { kind: "refused", code: "sandbox_pool_disabled", notices: [] },
    })
    renderList({
      environments: [
        env({ revision: 4 }),
        env({ id: "env-2", name: "Python" }),
        env({ id: "env-3", name: "Old", isEnabled: false }),
      ],
      sessionId: "s",
      defaultEnvironmentId: "env-1",
    })
    const row = (id: string) => screen.getByTestId(`project-environment-row-${id}`)
    expect(row("env-1")).toHaveTextContent("Node" + "Default" + "Host process on mac-mini")
    expect(row("env-2")).toHaveTextContent("Python" + "Cannot run now")
    expect(row("env-3")).toHaveTextContent("Old" + "Disabled")
    expect(mockForecast).toHaveBeenCalledWith(
      "project-1\0env-1",
      {
        projectId: "project-1",
        sessionId: "s",
        environment: { kind: "environment", environmentId: "env-1" },
      },
      "4"
    )
    expect(mockForecast).toHaveBeenCalledWith("project-1\0env-3", null, "1")
  })

  it("adds that setup failed, in words", () => {
    renderList({
      environments: [env(), env({ id: "env-2", name: "Python" })],
      lastRuns: new Map([
        ["env-1", { environmentId: "env-1", status: "failed" } as ProjectEnvironmentRun],
        ["env-2", { environmentId: "env-2", status: "succeeded" } as ProjectEnvironmentRun],
      ]),
    })
    expect(screen.getByTestId("project-environment-row-env-1")).toHaveTextContent(/setup failed$/)
    expect(screen.getByTestId("project-environment-row-env-2")).not.toHaveTextContent("setup")
  })

  it("asks no Host that cannot be reached, and then adds nothing", () => {
    renderList({ reachable: false, readOnly: true })
    expect(mockForecast).toHaveBeenLastCalledWith("project-1\0env-1", null, "1")
    const row = screen.getByTestId("project-environment-row-env-1")
    expect(row).toHaveTextContent("Not known")
    expect(row).toBeEnabled()
    expect(screen.getByRole("button", { name: /New environment/ })).toBeDisabled()
  })

  it("lists an unsaved definition first and marks it", () => {
    renderList({ unsaved: { id: "draft", name: "" }, selectedId: "draft" })
    const rows = screen.getAllByRole("button").filter((button) => button.dataset.testid)
    expect(rows[0]).toHaveAttribute("data-testid", "project-environment-row-draft")
    expect(rows[0]).toHaveTextContent("Untitled environment")
    expect(rows[0]).toHaveTextContent("Unsaved")
  })

  it("offers creating one from an empty list, with the reason to", () => {
    const { onCreate } = renderList({ environments: [] })
    expect(screen.getByTestId("project-environment-list-empty")).toHaveTextContent(
      "No environments yet"
    )
    fireEvent.click(screen.getByRole("button", { name: /New environment/ }))
    expect(onCreate).toHaveBeenCalled()
  })

  it("states a failed load and offers to read again", () => {
    const { onRetry } = renderList({ status: "error", error: "blocked", environments: [] })
    expect(screen.getByRole("alert")).toHaveTextContent("Could not load environments: blocked")
    fireEvent.click(screen.getByRole("button", { name: "Try again" }))
    expect(onRetry).toHaveBeenCalled()
  })

  it("shows placeholders only for a wait worth noticing, and no empty claim meanwhile", () => {
    jest.useFakeTimers()
    renderList({ status: "loading", environments: [] })
    expect(screen.queryByTestId("project-environment-list-loading")).not.toBeInTheDocument()
    expect(screen.queryByTestId("project-environment-list-empty")).not.toBeInTheDocument()
    act(() => {
      jest.advanceTimersByTime(250)
    })
    expect(screen.getByTestId("project-environment-list-loading")).toHaveTextContent(
      "Loading environments…"
    )
    expect(screen.getByRole("button", { name: /New environment/ })).toBeDisabled()
  })

  it("holds every row while a write is in flight", () => {
    renderList({ disabled: true })
    expect(screen.getByTestId("project-environment-row-env-1")).toBeDisabled()
    expect(screen.getByRole("button", { name: /New environment/ })).toBeDisabled()
  })
})
