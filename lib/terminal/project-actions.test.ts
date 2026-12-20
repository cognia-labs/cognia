import type { ChatSession } from "@cognia/agent-config-types"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import type { ProjectEnvironment } from "@cognia/plugin-contract/types/project-environment"

import {
  conversationActionTarget,
  listProjectActions,
  runProjectAction,
  runProjectActionAndReport,
  workspaceActionTarget,
  type ProjectAction,
} from "./project-actions"

jest.mock("@/lib/project-environment/executor", () => ({
  resolveEnvironmentScript: (
    script: { default: string; byOs?: Record<string, string> },
    os: string
  ) => script.byOs?.[os]?.trim() || script.default.trim(),
}))

const environment = (over: Partial<ProjectEnvironment> = {}): ProjectEnvironment =>
  ({
    id: "env-1",
    projectId: "p1",
    name: "Node",
    isEnabled: true,
    setupScript: { default: "pnpm install" },
    actions: [
      {
        id: "dev",
        name: "Dev server",
        script: { default: "pnpm dev", byOs: { windows: "pnpm.cmd dev" } },
      },
      { id: "empty", name: "Nothing", script: { default: "  " } },
    ],
    variables: { NODE_ENV: "development" },
    keyringReferences: [],
    createdAt: 0,
    updatedAt: 0,
    ...over,
  }) as ProjectEnvironment

const target = { cwd: "/repo", scope: "local" as const, projectId: "p1", sessionId: "s1" }
const entry = (env = environment()): ProjectAction => ({
  environment: env,
  action: env.actions[0]!,
})

describe("listProjectActions", () => {
  it("lists the runnable actions of the enabled environments", async () => {
    const off = environment({ id: "env-2", isEnabled: false })
    const actions = await listProjectActions("p1", { list: async () => [environment(), off] })
    expect(actions.map((a) => `${a.environment.id}:${a.action.id}`)).toEqual(["env-1:dev"])
  })
})

describe("action targets", () => {
  const session = (executionContext: unknown) =>
    ({ id: "s1", projectId: "p1", executionContext }) as Pick<
      ChatSession,
      "id" | "projectId" | "executionContext"
    >

  it("runs a conversation's actions in its worktree, else its checkout", () => {
    expect(
      conversationActionTarget(
        session({
          location: "managedWorktree",
          projectId: "p1",
          projectRoot: "/repo",
          worktreePath: "/wt/a",
        })
      )
    ).toEqual({ cwd: "/wt/a", scope: "managedWorktree", projectId: "p1", sessionId: "s1" })
    expect(
      conversationActionTarget(
        session({ location: "local", projectId: "p1", projectRoot: "/repo" })
      )
    ).toEqual({ cwd: "/repo", scope: "local", projectId: "p1", sessionId: "s1" })
    expect(conversationActionTarget(session(undefined))).toBeNull()
    expect(
      conversationActionTarget(session({ location: "local", projectId: "p1", projectRoot: "" }))
    ).toBeNull()
  })

  it("runs a workspace's actions in its primary checkout", () => {
    const project = {
      id: "p1",
      roots: [
        { id: "b", path: "/b" },
        { id: "a", path: "/a", isPrimary: true },
      ],
    } as unknown as Pick<Project, "id" | "roots">
    expect(workspaceActionTarget(project)).toEqual({ cwd: "/a", scope: "local", projectId: "p1" })
    expect(workspaceActionTarget({ id: "p2", roots: [] })).toBeNull()
  })
})

describe("runProjectAction", () => {
  it("runs an action without secrets live in a terminal tab, with the Host's script", async () => {
    const runInTerminal = jest.fn(async () => undefined)
    const execute = jest.fn()
    await expect(
      runProjectAction(entry(), target, { hostOs: async () => "windows", runInTerminal, execute })
    ).resolves.toEqual({ kind: "terminal" })
    expect(runInTerminal).toHaveBeenCalledWith("pnpm.cmd dev", "/repo", "s1", {
      env: { NODE_ENV: "development" },
      title: "Dev server",
    })
    expect(execute).not.toHaveBeenCalled()
  })

  it("falls back to the portable script when the Host's OS is unknown", async () => {
    const runInTerminal = jest.fn(async () => undefined)
    await runProjectAction(
      entry(environment({ variables: {} })),
      { ...target, sessionId: undefined },
      {
        hostOs: async () => null,
        runInTerminal,
      }
    )
    expect(runInTerminal).toHaveBeenCalledWith("pnpm dev", "/repo", "", { title: "Dev server" })
  })

  it("runs an action whose environment holds secrets on the Host", async () => {
    const result = { success: true, bypassed: false, stdout: "ok" }
    const execute = jest.fn(async () => result)
    const runInTerminal = jest.fn()
    const secretive = environment({ keyringReferences: [{ variable: "TOKEN", keyringRef: "k" }] })
    await expect(
      runProjectAction(
        entry(secretive),
        { ...target, scope: "managedWorktree" },
        { execute, runInTerminal }
      )
    ).resolves.toEqual({ kind: "completed", result })
    expect(execute).toHaveBeenCalledWith({
      environment: secretive,
      executionRoot: "/repo",
      scope: "managedWorktree",
      surface: "interactive",
      actionId: "dev",
      credentialContext: { sessionId: "s1" },
    })
    expect(runInTerminal).not.toHaveBeenCalled()
  })

  it("refuses an action with nothing to run on this Host", async () => {
    const env = environment({
      actions: [
        { id: "win", name: "Windows only", script: { default: "", byOs: { windows: "x" } } },
      ],
    })
    await expect(
      runProjectAction({ environment: env, action: env.actions[0]! }, target, {
        hostOs: async () => "macos",
        runInTerminal: jest.fn(),
      })
    ).rejects.toThrow("has no script")
  })
})

describe("runProjectActionAndReport", () => {
  const t = (key: string, values?: Record<string, unknown>) => `${key}:${String(values?.name)}`

  it("stays quiet for a terminal tab and reports a Host run's end", async () => {
    const notify = jest.fn()
    await runProjectActionAndReport(entry(), target, t, {
      run: async () => ({ kind: "terminal" }),
      notify,
    })
    expect(notify).not.toHaveBeenCalled()

    await runProjectActionAndReport(entry(), target, t, {
      run: async () => ({
        kind: "completed",
        result: { success: true, bypassed: false, stdout: "a\nb" },
      }),
      notify,
    })
    expect(notify).toHaveBeenLastCalledWith(
      "success",
      "terminal.projectActions.succeeded:Dev server",
      "a\nb"
    )

    await runProjectActionAndReport(entry(), target, t, {
      run: async () => ({
        kind: "completed",
        result: { success: false, bypassed: false, stderr: "boom", exitCode: 1 },
      }),
      notify,
    })
    expect(notify).toHaveBeenLastCalledWith(
      "error",
      "terminal.projectActions.failed:Dev server",
      "boom"
    )
  })

  it("reports and rethrows an action that could not start", async () => {
    const notify = jest.fn()
    await expect(
      runProjectActionAndReport(entry(), target, t, {
        run: async () => {
          throw new Error("spawn denied")
        },
        notify,
      })
    ).rejects.toThrow("spawn denied")
    expect(notify).toHaveBeenCalledWith(
      "error",
      "terminal.projectActions.startFailed:Dev server",
      "spawn denied"
    )
  })
})
