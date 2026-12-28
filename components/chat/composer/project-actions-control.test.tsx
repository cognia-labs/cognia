import { act, render, renderHook, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import type { ChatSession } from "@cognia/agent-config-types"

import terminalMessages from "@/i18n/messages/en/terminal.json"
import {
  projectActionRunId,
  runningProjectActions,
  type ProjectAction,
} from "@/lib/terminal/project-actions"
import type { ProjectEnvironmentsState } from "@/hooks/workspace/use-project-environments"
import { ProjectActionsControl, useThreadProjectActions } from "./project-actions-control"

const mockRetry = jest.fn()
let mockEnvironments: ProjectEnvironmentsState
const mockUseEnvironments = jest.fn((_projectId: string | undefined) => mockEnvironments)
jest.mock("@/hooks/workspace/use-project-environments", () => ({
  useProjectEnvironments: (projectId: string | undefined) => mockUseEnvironments(projectId),
}))
const mockList = jest.fn(async (..._args: unknown[]): Promise<ProjectAction[]> => [])
const mockRunAndReport = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/terminal/project-actions", () => ({
  ...jest.requireActual("@/lib/terminal/project-actions"),
  listProjectActions: (...args: unknown[]) => mockList(...args),
  runProjectActionAndReport: (...args: unknown[]) => mockRunAndReport(...args),
}))

const env = { id: "env-1", name: "Node" } as ProjectAction["environment"]
const actions: ProjectAction[] = [
  { environment: env, action: { id: "dev", name: "Dev server", script: { default: "pnpm dev" } } },
  { environment: env, action: { id: "test", name: "Run tests", script: { default: "pnpm test" } } },
]
const chat = {
  id: "s1",
  projectId: "p1",
  executionContext: { location: "local", projectId: "p1", projectRoot: "/repo" },
} as unknown as ChatSession
const target = { cwd: "/repo", scope: "local" as const, projectId: "p1", sessionId: "s1" }

const stored = (environments: unknown[]) =>
  ({
    status: "ready",
    environments,
    defaultEnvironmentId: "env-1",
    retry: mockRetry,
  }) as ProjectEnvironmentsState

beforeEach(() => {
  jest.clearAllMocks()
  mockEnvironments = stored([env])
})

describe("useThreadProjectActions", () => {
  it("loads the workspace's actions with the thread's working copy as their target", async () => {
    mockList.mockResolvedValue(actions)
    const { result } = renderHook(() => useThreadProjectActions(chat))
    await waitFor(() => expect(result.current.actions).toHaveLength(2))
    expect(result.current.target).toEqual(target)
    expect(mockUseEnvironments).toHaveBeenCalledWith("p1")
    const [asked, deps] = mockList.mock.calls[0] as [unknown, { read: () => Promise<unknown> }]
    expect(asked).toEqual(target)
    expect(await deps.read()).toEqual({ environments: [env], defaultEnvironmentId: "env-1" })
  })

  it("asks nothing before the environments are read, and again when one is edited", async () => {
    mockList.mockResolvedValue(actions)
    mockEnvironments = { ...stored([]), status: "loading" }
    const { result, rerender } = renderHook(() => useThreadProjectActions(chat))
    expect(mockList).not.toHaveBeenCalled()

    mockEnvironments = stored([env])
    rerender()
    await waitFor(() => expect(result.current.actions).toHaveLength(2))
    mockList.mockResolvedValue(actions.slice(0, 1))
    mockEnvironments = stored([{ ...env, revision: 2 }])
    rerender()
    await waitFor(() => expect(result.current.actions).toHaveLength(1))
  })

  it("offers nothing for a thread without a directory", () => {
    const { result } = renderHook(() =>
      useThreadProjectActions({ ...chat, executionContext: undefined })
    )
    expect(result.current).toEqual({ actions: [], target: null })
    expect(mockList).not.toHaveBeenCalled()
  })
})

describe("ProjectActionsControl", () => {
  it("lists the actions and runs the one picked against the thread's copy", async () => {
    const user = userEvent.setup()
    render(
      <NextIntlClientProvider locale="en" messages={{ terminal: terminalMessages }}>
        <ProjectActionsControl actions={actions} target={target} />
      </NextIntlClientProvider>
    )
    await user.click(screen.getByRole("button", { name: "Run a project action" }))
    await user.click(await screen.findByTestId("project-action-test"))
    await waitFor(() =>
      expect(mockRunAndReport).toHaveBeenCalledWith(actions[1], target, expect.any(Function))
    )
  })

  it("offers to stop an action that runs, even while a turn holds back new ones", async () => {
    const user = userEvent.setup()
    const controller = new AbortController()
    runningProjectActions.setState({
      runs: { [projectActionRunId(actions[1]!, target)]: controller },
    })
    render(
      <NextIntlClientProvider locale="en" messages={{ terminal: terminalMessages }}>
        <ProjectActionsControl actions={actions} target={target} disabled />
      </NextIntlClientProvider>
    )
    await user.click(screen.getByRole("button", { name: "Run a project action" }))
    expect(await screen.findByTestId("project-action-dev")).toHaveAttribute("data-disabled")
    await user.click(screen.getByRole("menuitem", { name: /Stop Run tests/ }))
    expect(controller.signal.aborted).toBe(true)
    expect(mockRunAndReport).not.toHaveBeenCalled()

    act(() => runningProjectActions.setState({ runs: {} }))
    expect(screen.getByRole("button", { name: "Run a project action" })).toBeDisabled()
  })
})
