import { render, renderHook, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import type { ChatSession } from "@cognia/agent-config-types"

import terminalMessages from "@/i18n/messages/en/terminal.json"
import type { ProjectAction } from "@/lib/terminal/project-actions"
import { ProjectActionsControl, useThreadProjectActions } from "./project-actions-control"

const mockList = jest.fn(async (_projectId: string): Promise<ProjectAction[]> => [])
const mockRunAndReport = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/terminal/project-actions", () => ({
  ...jest.requireActual("@/lib/terminal/project-actions"),
  listProjectActions: (projectId: string) => mockList(projectId),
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
    expect(mockList).toHaveBeenCalledWith("p1")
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
})
