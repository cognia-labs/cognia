import "fake-indexeddb/auto"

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
import { ProjectActionsControl, useThreadProjectActions } from "./project-actions-control"

const mockEnvironments = jest.fn(async (_projectId: string): Promise<unknown[]> => [])
jest.mock("@/lib/db/project-environments", () => ({
  listProjectEnvironments: (projectId: string) => mockEnvironments(projectId),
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

beforeEach(() => jest.clearAllMocks())

describe("useThreadProjectActions", () => {
  it("loads the workspace's actions with the thread's working copy as their target", async () => {
    mockList.mockResolvedValue(actions)
    const { result } = renderHook(() => useThreadProjectActions(chat))
    await waitFor(() => expect(result.current.actions).toHaveLength(2))
    expect(result.current.target).toEqual(target)
    expect(mockEnvironments).toHaveBeenCalledWith("p1")
    expect(mockList).toHaveBeenCalledWith(target, expect.anything())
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
