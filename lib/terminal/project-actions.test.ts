import type { ChatSession } from "@cognia/agent-config-types"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import type { ProjectEnvironment } from "@cognia/plugin-contract/types/project-environment"

import {
  conversationActionTarget,
  listProjectActions,
  projectActionRunId,
  runningProjectActions,
  runProjectAction,
  runProjectActionAndReport,
  workspaceActionTarget,
  type ProjectAction,
  type ProjectActionOutcome,
} from "./project-actions"
import type { ProjectEnvironmentExecutionResult } from "@/lib/project-environment/executor"
import { ExecutionRouteChangedError } from "@/lib/project-environment/host-route"
import { HostConsentRequiredError } from "@/lib/tauri/admin-lease"
import type { EnvironmentForRun } from "@/lib/project-environment/resolve-environment"

let mockHost = "local"
jest.mock("@/lib/project-environment/host-route", () => ({
  ...jest.requireActual("@/lib/project-environment/host-route"),
  currentEnvironmentHostKey: () => mockHost,
}))
jest.mock("./host-capabilities", () => ({
  currentTerminalHostKey: () => mockHost,
  terminalHostPlatform: async () => "windows",
}))
beforeEach(() => {
  mockHost = "local"
})

jest.mock("sonner", () => ({
  toast: { loading: jest.fn(), success: jest.fn(), error: jest.fn(), info: jest.fn() },
}))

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
    revision: 1,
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
  const none = { missingSecretVariables: [], overriddenVariables: [] }
  const asStored = async (env: ProjectEnvironment): Promise<EnvironmentForRun> => ({
    environment: env,
    verdict: { kind: "absent" },
    ...none,
  })
  const names = (actions: ProjectAction[]) =>
    actions.map((a) => `${a.environment.id}:${a.action.id}`)

  const kept = (...environments: ProjectEnvironment[]) => ({
    read: async () => ({ defaultEnvironmentId: null, environments }),
  })

  it("lists the runnable actions of the enabled environments", async () => {
    const off = environment({ id: "env-2", isEnabled: false })
    const actions = await listProjectActions(target, {
      ...kept(environment(), off),
      resolve: asStored,
    })
    expect(names(actions)).toEqual(["env-1:dev"])
  })

  it("lists the repository's approved actions once, with the chosen environment's variables", async () => {
    const other = environment({ id: "env-2", variables: { NODE_ENV: "test" } })
    const resolve = jest.fn(async (env: ProjectEnvironment): Promise<EnvironmentForRun> => ({
      environment: {
        ...env,
        actions: [{ id: "ci", name: "CI", script: { default: "pnpm ci" } }],
      },
      verdict: { kind: "approved" } as EnvironmentForRun["verdict"],
      ...none,
    }))
    const actions = await listProjectActions(
      {
        ...target,
        cwd: "/wt/a",
        environment: { kind: "environment", environmentId: "env-2" },
      },
      { ...kept(environment(), other), resolve }
    )
    expect(names(actions)).toEqual(["env-2:ci"])
    expect(actions[0]!.environment.variables).toEqual({ NODE_ENV: "test" })
    expect(resolve).toHaveBeenCalledWith(other, "/wt/a")
  })
})

describe("action targets", () => {
  const session = (executionContext: unknown) =>
    ({ id: "s1", projectId: "p1", executionContext }) as Pick<
      ChatSession,
      "id" | "projectId" | "executionContext"
    >

  const worktree = {
    location: "managedWorktree",
    projectId: "p1",
    projectRoot: "/repo",
    environment: { kind: "environment", environmentId: "env-1" },
    workspaceBinding: { kind: "managed", workspaceId: "w1" },
  }

  it("runs a conversation's actions in its worktree, else its checkout", () => {
    expect(
      conversationActionTarget(
        session({
          ...worktree,
          execution: { roots: [{ role: "primary", aliasPath: "/isolated/app" }] },
        })
      )
    ).toEqual({
      cwd: "/isolated/app",
      scope: "managedWorktree",
      projectId: "p1",
      environment: { kind: "environment", environmentId: "env-1" },
      sessionId: "s1",
    })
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

  it("has no place for a worktree that is not on this device, or a folder on an SSH machine", () => {
    expect(
      conversationActionTarget(
        session({ ...worktree, managedWorkspace: { availability: "missing-on-device" } })
      )
    ).toBeNull()
    expect(
      conversationActionTarget(
        session({
          ...worktree,
          workspaceBinding: { kind: "ssh", profileId: "h", remoteRoot: "/srv/app" },
        })
      )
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
      projectId: "p1",
      hostKey: "local",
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
    expect(runInTerminal).toHaveBeenCalledWith("pnpm dev", "/repo", "", {
      title: "Dev server",
      projectId: "p1",
      hostKey: "local",
    })
  })

  it("asks the terminal's own machine for the script", async () => {
    const runInTerminal = jest.fn(async () => undefined)
    await runProjectAction(entry(), target, { runInTerminal })
    expect(runInTerminal).toHaveBeenCalledWith(
      "pnpm.cmd dev",
      "/repo",
      "s1",
      expect.objectContaining({ hostKey: "local" })
    )
  })

  it("names the Host the script was chosen for, also when another one is selected meanwhile", async () => {
    const runInTerminal = jest.fn(async () => undefined)
    await runProjectAction(entry(), target, {
      hostOs: async () => {
        mockHost = "remote:b"
        return "linux"
      },
      runInTerminal,
    })
    expect(runInTerminal).toHaveBeenCalledWith(
      "pnpm dev",
      "/repo",
      "s1",
      expect.objectContaining({ hostKey: "local" })
    )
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

    const { signal } = new AbortController()
    await runProjectAction(entry(secretive), target, { execute }, signal)
    expect(execute).toHaveBeenLastCalledWith(expect.objectContaining({ signal }))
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
  const current = async (action: ProjectAction) => action

  it("runs the action as it is declared now, and none that is gone", async () => {
    const edited = entry(
      environment({
        actions: [{ id: "dev", name: "Dev server", script: { default: "pnpm dev --port 4000" } }],
      })
    )
    const run = jest.fn(async () => ({ kind: "terminal" as const }))
    await runProjectActionAndReport(entry(), target, t, { current: async () => edited, run })
    expect(run).toHaveBeenCalledWith(edited, target, expect.any(AbortSignal), expect.any(Function))

    run.mockClear()
    const notify = jest.fn()
    await expect(
      runProjectActionAndReport(entry(), target, t, { current: async () => undefined, run, notify })
    ).rejects.toThrow("terminal.projectActions.gone:Dev server")
    expect(run).not.toHaveBeenCalled()
    expect(notify).toHaveBeenCalledWith(
      "error",
      "terminal.projectActions.startFailed:Dev server",
      "terminal.projectActions.gone:Dev server",
      undefined
    )
  })

  it("does not move to a Host that is selected before the action starts", async () => {
    const run = jest.fn()
    await expect(
      runProjectActionAndReport(entry(), target, t, {
        current: async (action) => {
          mockHost = "remote:b"
          return action
        },
        run,
        notify: jest.fn(),
      })
    ).rejects.toThrow(ExecutionRouteChangedError)
    expect(run).not.toHaveBeenCalled()
  })

  it("stays quiet for a terminal tab and reports a Host run's end", async () => {
    const notify = jest.fn()
    await runProjectActionAndReport(entry(), target, t, {
      current,
      run: async () => ({ kind: "terminal" }),
      notify,
    })
    expect(notify).not.toHaveBeenCalled()

    await runProjectActionAndReport(entry(), target, t, {
      current,
      run: async () => ({
        kind: "completed",
        result: { success: true, bypassed: false, stdout: "a\nb" },
      }),
      notify,
    })
    expect(notify).toHaveBeenLastCalledWith(
      "success",
      "terminal.projectActions.succeeded:Dev server",
      "a\nb",
      undefined
    )

    await runProjectActionAndReport(entry(), target, t, {
      current,
      run: async () => ({
        kind: "completed",
        result: {
          success: false,
          bypassed: false,
          stderr: "boom",
          exitCode: 1,
          error: "Project environment action exited with code 1",
        },
      }),
      notify,
    })
    expect(notify).toHaveBeenLastCalledWith(
      "error",
      "terminal.projectActions.failed:Dev server",
      "boom",
      undefined
    )
  })

  it("reports and rethrows an action that could not start", async () => {
    const notify = jest.fn()
    await expect(
      runProjectActionAndReport(entry(), target, t, {
        current,
        run: async () => {
          throw new Error("spawn denied")
        },
        notify,
      })
    ).rejects.toThrow("spawn denied")
    expect(notify).toHaveBeenCalledWith(
      "error",
      "terminal.projectActions.startFailed:Dev server",
      "spawn denied",
      undefined
    )
  })

  describe("an action the Host runs out of sight", () => {
    const secretive = entry(
      environment({ keyringReferences: [{ variable: "TOKEN", keyringRef: "k" }] })
    )
    const runId = projectActionRunId(secretive, target)
    const isRunning = () => runId in runningProjectActions.getState().runs

    /** A run that ends when the test says so, or when it is stopped. */
    function start() {
      const notify = jest.fn()
      const progress = jest.fn()
      let end: (result: ProjectEnvironmentExecutionResult) => void = () => {}
      const run = jest.fn(
        (_entry: unknown, _target: unknown, signal?: AbortSignal) =>
          new Promise<ProjectActionOutcome>((resolve) => {
            end = (result) => resolve({ kind: "completed", result })
            signal?.addEventListener("abort", () =>
              end({ success: false, bypassed: false, cancelled: true })
            )
          })
      )
      const report = () =>
        runProjectActionAndReport(secretive, target, t, { current, run, notify, progress })
      return { notify, progress, run, report, end: (r: Parameters<typeof end>[0]) => end(r) }
    }

    it("shows that it runs, and can be stopped from its message", async () => {
      const { notify, progress, report } = start()
      const reported = report()
      await Promise.resolve()
      expect(isRunning()).toBe(true)
      expect(progress).toHaveBeenCalledWith(runId, "terminal.projectActions.running:Dev server", {
        label: "terminal.projectActions.stopLabel:undefined",
        run: expect.any(Function),
      })

      progress.mock.calls[0]![2].run()
      expect(progress).toHaveBeenLastCalledWith(
        runId,
        "terminal.projectActions.stopping:Dev server"
      )
      await reported
      expect(isRunning()).toBe(false)
      expect(notify.mock.calls).toEqual([
        ["info", "terminal.projectActions.stopped:Dev server", undefined, runId],
      ])
    })

    it("says while and after a stop that the Host did not confirm it", async () => {
      const { notify, progress, run } = start()
      let unconfirmed: () => void = () => {}
      let end: (result: ProjectEnvironmentExecutionResult) => void = () => {}
      run.mockImplementation(((...args: unknown[]) => {
        unconfirmed = args[3] as () => void
        return new Promise<ProjectActionOutcome>((resolve) => {
          end = (result) => resolve({ kind: "completed", result })
        })
      }) as never)
      const reported = runProjectActionAndReport(secretive, target, t, {
        current,
        run,
        notify,
        progress,
      })
      await Promise.resolve()
      progress.mock.calls[0]![2].run()
      unconfirmed()
      expect(progress).toHaveBeenLastCalledWith(
        runId,
        "terminal.projectActions.stopUnconfirmed:Dev server"
      )
      end({ success: false, bypassed: false, stopUnconfirmed: true, error: "offline" })
      await reported
      expect(notify.mock.calls).toEqual([
        ["error", "terminal.projectActions.stopUnconfirmed:Dev server", "offline", runId],
      ])
    })

    it.each([
      ["K7Q2", 'terminal.projectActions.approveCode:{"code":"K7Q2"}'],
      [null, "terminal.projectActions.approve"],
    ])("says that the Host has to approve it first (code %s)", async (code, detail) => {
      const { notify, progress, run } = start()
      run.mockResolvedValue({
        kind: "completed",
        result: {
          success: false,
          bypassed: false,
          error: "REMOTE_CONSENT_REQUIRED",
          needsApproval: new HostConsentRequiredError("REMOTE_CONSENT_REQUIRED", code),
        },
      })
      const say = (key: string, values?: Record<string, unknown>) =>
        values && !("name" in values) ? `${key}:${JSON.stringify(values)}` : key
      await runProjectActionAndReport(secretive, target, say as never, {
        current,
        run,
        notify,
        progress,
      })
      expect(notify.mock.calls).toEqual([
        ["info", "terminal.projectActions.needsApproval", detail, runId],
      ])
    })

    it("is not started twice in one working copy", async () => {
      const first = start()
      const reported = first.report()
      await Promise.resolve()
      const second = start()
      await second.report()
      expect(second.run).not.toHaveBeenCalled()
      first.end({ success: true, bypassed: false, stdout: "ok" })
      await reported
      expect(first.notify).toHaveBeenCalledWith(
        "success",
        "terminal.projectActions.succeeded:Dev server",
        "ok",
        runId
      )
    })

    it("is another run on another Host", async () => {
      const first = start()
      const onFirst = first.report()
      await Promise.resolve()
      mockHost = "remote:b"
      const second = start()
      const onSecond = second.report()
      await Promise.resolve()
      expect(second.run).toHaveBeenCalledTimes(1)

      runningProjectActions
        .getState()
        .runs[projectActionRunId(secretive, target, "remote:b")]!.abort()
      await onSecond
      expect(isRunning()).toBe(true)
      first.end({ success: true, bypassed: false })
      await onFirst
      expect(first.notify).toHaveBeenCalledWith(
        "success",
        "terminal.projectActions.succeeded:Dev server",
        undefined,
        runId
      )
    })

    it("says that it took too long, with the end of its output", async () => {
      const { notify, report, end } = start()
      const reported = report()
      await Promise.resolve()
      end({
        success: false,
        bypassed: false,
        timedOut: true,
        error: "Project environment action timed out",
        stdout: "still building",
      })
      await reported
      expect(notify).toHaveBeenCalledWith(
        "error",
        "terminal.projectActions.timedOut:Dev server",
        "still building",
        runId
      )
    })

    it("is forgotten when it could not start", async () => {
      const notify = jest.fn()
      await expect(
        runProjectActionAndReport(secretive, target, t, {
          current,
          run: async () => {
            throw new Error("offline")
          },
          notify,
          progress: jest.fn(),
        })
      ).rejects.toThrow("offline")
      expect(isRunning()).toBe(false)
      expect(notify).toHaveBeenCalledWith(
        "error",
        "terminal.projectActions.startFailed:Dev server",
        "offline",
        runId
      )
    })
  })

  it("puts the result in place of the progress message, whose button keeps it open", async () => {
    const { toast } = await import("sonner")
    const secretive = entry(
      environment({ keyringReferences: [{ variable: "TOKEN", keyringRef: "k" }] })
    )
    const id = projectActionRunId(secretive, target)
    const preventDefault = jest.fn()
    await runProjectActionAndReport(secretive, target, t, {
      current,
      run: async (_entry, _target, signal) => {
        await new Promise((resolve) => setTimeout(resolve, 5))
        const { action } = jest.mocked(toast.loading).mock.calls[0]![1] as unknown as {
          action: { onClick: (event: { preventDefault: () => void }) => void }
        }
        action.onClick({ preventDefault })
        expect(signal?.aborted).toBe(true)
        return { kind: "completed", result: { success: false, bypassed: false, cancelled: true } }
      },
    })
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(preventDefault).toHaveBeenCalled()
    expect(toast.loading).toHaveBeenLastCalledWith("terminal.projectActions.stopping:Dev server", {
      id,
      action: undefined,
    })
    expect(toast.info).toHaveBeenCalledWith("terminal.projectActions.stopped:Dev server", {
      id,
      action: undefined,
    })
  })
})
