const platformMock = jest.fn(() => "macos")
jest.mock("@tauri-apps/plugin-os", () => ({ platform: () => platformMock() }))

let tauri = true
const ensureExecutionPortLease = jest.fn()
jest.mock("@/lib/task-workspace/execution-port-lease", () => ({
  ensureExecutionPortLease: (...args: unknown[]) => ensureExecutionPortLease(...args),
}))
const callMock = jest.fn()
jest.mock("@/lib/tauri", () => ({
  isTauri: () => tauri,
  transport: { call: (...args: unknown[]) => callMock(...args) },
}))

const recordRunMock = jest.fn()
const listRunsMock = jest.fn()
jest.mock("@/lib/db/project-environments", () => ({
  recordEnvironmentRun: (...args: unknown[]) => recordRunMock(...args),
  listEnvironmentRuns: (...args: unknown[]) => listRunsMock(...args),
}))

let workspaceFiles: Record<string, string> = {}
let workspacePaths = new Set<string>()
let workspaceStatFails = false
jest.mock("@/lib/files/workspace-fs", () => ({
  readWorkspaceFile: async (_root: string, relPath: string) => {
    if (relPath in workspaceFiles) return workspaceFiles[relPath]
    throw new Error(`missing ${relPath}`)
  },
  statWorkspaceFile: async (_root: string, relPath: string) => {
    if (workspaceStatFails) throw new Error("unavailable workspace")
    return {
      exists: relPath in workspaceFiles || workspacePaths.has(relPath),
      isDir: workspacePaths.has(relPath),
      size: workspaceFiles[relPath]?.length ?? 0,
      mtimeMs: 1,
    }
  },
}))
jest.mock("@/lib/data/crypto", () => ({
  sha256Hex: async (value: string) =>
    jest
      .requireActual<typeof import("node:crypto")>("node:crypto")
      .createHash("sha256")
      .update(value)
      .digest("hex"),
}))
let projectsMock: unknown[] = []
jest.mock("@/lib/db/projects", () => ({ getAllProjects: async () => projectsMock }))
let restrictedMock = false
jest.mock("@/lib/workspace/trust-gate", () => ({
  isWorkspaceRestricted: async () => restrictedMock,
}))
jest.mock("@/lib/db/settings", () => ({ getSettings: async () => ({}) }))
let secretPreflightOverrides: Record<string, { status: string; revision?: string }> | null = null
jest.mock("./project-secrets", () => ({
  preflightProjectSecrets: async (_cwd: string, refs: readonly string[]) =>
    refs.map((keyringRef) => {
      if (secretPreflightOverrides && keyringRef in secretPreflightOverrides) {
        return { keyringRef, ...secretPreflightOverrides[keyringRef] }
      }
      return { keyringRef, status: "bound", revision: "rev-default" }
    }),
}))

import {
  executeProjectEnvironment,
  invokeHostExecute,
  resolveEnvironmentScript,
  SCRIPT_TIMEOUT_SECS,
} from "./executor"
import { createHash } from "node:crypto"
import { miseStepId, readMiseFiles } from "@/lib/workspace/mise-step"
import type {
  ProjectEnvironment,
  ProjectEnvironmentRun,
} from "@cognia/plugin-contract/types/project-environment"
import {
  __setPromptOverrideSnapshotForTests,
  buildPromptOverrideSnapshot,
} from "@/lib/prompts/snapshot"
import { BOOTSTRAP_SYSTEM_PROMPTS } from "./bootstrap-prompts"
import {
  __resetRoutingForTests,
  setActiveRemoteEndpoint,
  setActiveRemoteTransport,
  type RemoteHostEndpoint,
} from "@/lib/tauri/transport-routing"
import {
  clearActiveRuntimeTargetContext,
  setActiveRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"
import type { Transport } from "@/lib/tauri/transport-types"
import requestSchemas from "@/protocol/companion-request-schemas.json"

it("shares a pinned host invocation with callers that supply only the transport and scope check", async () => {
  const call = jest
    .fn()
    .mockResolvedValue({ exit_code: 0, timed_out: false, stdout: "", stderr: "" })
  const assertCurrent = jest.fn()
  const payload = { script: { default: "fixture" }, variables: { MODE: "test" } }
  const result = await invokeHostExecute({ transport: { call }, assertCurrent }, payload, undefined)
  expect(result.exit_code).toBe(0)
  expect(assertCurrent).toHaveBeenCalledTimes(1)
  expect(call).toHaveBeenCalledWith("project_environment_execute", {
    ...payload,
    operationId: expect.any(String),
  })
})

describe("waiting for a run", () => {
  const done = { exit_code: 0, timed_out: false, stdout: "done", stderr: "" }
  const waiting = { ...done, exit_code: null, stdout: "", pending: true }
  const input = { executionRoot: "/repo", scope: "local" as const, surface: "interactive" as const }
  const requests = () => callMock.mock.calls.map(([, request]) => request)

  it("asks again by the run's id until it ended, and sends the rest only once", async () => {
    callMock
      .mockResolvedValueOnce(waiting)
      .mockResolvedValueOnce(waiting)
      .mockResolvedValueOnce(done)
    const result = await executeProjectEnvironment({ ...input, environment, actionId: "test" })
    expect(result).toMatchObject({ success: true, stdout: "done" })
    const [first, ...later] = requests()
    expect(first).toMatchObject({ variables: environment.variables, cwd: "/repo" })
    const { script, cwd, operationId } = first
    // The desktop command requires both, so they are sent empty.
    const again = { script, cwd, operationId, resume: true, variables: {}, keyringReferences: [] }
    expect(later).toEqual([again, again])
  })

  it("sends only what the paired Host's request contract admits", async () => {
    const { default: Ajv } = await import("ajv")
    const schema = requestSchemas.commands.project_environment_execute
    const admits = new Ajv({ strict: false }).compile(schema)
    workspaceFiles = { "mise.toml": "[tools]\n", "mise.lock": "lock" }
    const read = await readMiseFiles("/repo", {
      readFile: async (_root, path) => {
        if (!(path in workspaceFiles)) throw new Error("missing")
        return workspaceFiles[path]
      },
      sha256Hex: async (value) => createHash("sha256").update(value).digest("hex"),
    })
    const accepted = [miseStepId(read!.digest)]
    projectsMock = [
      { id: environment.projectId, workspaceProvisioning: { accepted, reviewed: accepted } },
    ]
    callMock.mockResolvedValueOnce(waiting).mockResolvedValueOnce({ ...done, same_setup: "s" })
    const reuse = { enabled: true, inputs: [], outputs: ["node_modules"] }
    const policy = { requiredRuntimeCapabilities: [], network: "off" as const }
    await executeProjectEnvironment({
      ...input,
      environment: { ...environment, setupReuse: reuse, policy },
    })
    expect(requests()).toHaveLength(3)
    expect(requests()[0].mise).toBeDefined()
    expect(requests()[2].setup.seen).toBe("s")
    for (const request of requests()) {
      // JSON drops what is undefined on the way to the Host.
      admits(JSON.parse(JSON.stringify(request)))
      expect(admits.errors).toBeNull()
    }
  })

  it("does not ask another Host for the run once the connection moved", async () => {
    setActiveRuntimeTargetContext("acct-01", "host-a", 1)
    callMock.mockImplementationOnce(async () => {
      setActiveRuntimeTargetContext("acct-01", "host-b", 2)
      return waiting
    })
    const result = await executeProjectEnvironment({ ...input, environment, actionId: "test" })
    expect(result.success).toBe(false)
    expect(result.error).toMatch(/no longer the connected one/)
    expect(callMock).toHaveBeenCalledTimes(1)
  })
})

type HostRequest = {
  cwd: string
  script: { default: string }
  mise?: unknown
  setup?: { key?: string; join?: "any" | "waited"; seen?: string }
}

/**
 * The Host's rules for a directory (`project_environment.rs`): one run at a
 * time, and an equal setup that just succeeded answers the next one.
 */
function directoryHost(run: (request: HostRequest) => Promise<unknown>) {
  const succeeded = { stdout: "", stderr: "", exit_code: 0, timed_out: false }
  const turns = new Map<string, Promise<unknown>>()
  const finished = new Map<string, { id: string; key?: string; at: number }>()
  const ran: string[] = []
  let clock = 0
  callMock.mockImplementation((name: string, request: HostRequest) => {
    if (name !== "project_environment_execute") return Promise.resolve({ terminated: true })
    const root = request.cwd.replace(/\/+$/, "")
    const arrived = ++clock
    const turn = (turns.get(root) ?? Promise.resolve()).then(async () => {
      const { setup } = request
      const last = finished.get(root)
      if (
        last?.key &&
        last.key === setup?.key &&
        last.id !== setup.seen &&
        (setup.join === "any" || (setup.join === "waited" && last.at > arrived))
      ) {
        return { ...succeeded, same_setup: last.id }
      }
      if (setup) finished.delete(root)
      ran.push(request.script.default)
      const result = { ...succeeded, ...((await run(request)) as object) }
      if (setup && result.exit_code === 0) {
        finished.set(root, { id: `setup-${ran.length}`, key: setup.key, at: ++clock })
      }
      return result
    })
    turns.set(
      root,
      turn.catch(() => undefined)
    )
    return turn
  })
  return ran
}

const environment: ProjectEnvironment = {
  id: "env-1",
  projectId: "project-1",
  name: "Development",
  isEnabled: true,
  setupScript: { default: "install", byOs: { macos: "pnpm install" } },
  actions: [{ id: "test", name: "Test", script: { default: "pnpm test" } }],
  variables: { NODE_ENV: "development" },
  keyringReferences: [{ variable: "API_TOKEN", keyringRef: "project:token" }],
  revision: 1,
  createdAt: 1,
  updatedAt: 1,
}

beforeEach(() => {
  __resetRoutingForTests()
  clearActiveRuntimeTargetContext()
  ensureExecutionPortLease.mockReset().mockResolvedValue(null)
  tauri = true
  secretPreflightOverrides = null
  callMock.mockReset().mockResolvedValue({
    stdout: "ok",
    stderr: "",
    exit_code: 0,
    timed_out: false,
  })
  recordRunMock.mockReset().mockResolvedValue(undefined)
  listRunsMock.mockReset().mockResolvedValue([])
  workspaceFiles = {}
  workspacePaths = new Set()
  workspaceStatFails = false
  platformMock.mockReset().mockReturnValue("macos")
  projectsMock = []
  restrictedMock = false
})

it("gives an action the time of a setup, unless the caller names a limit", async () => {
  const input = {
    environment,
    executionRoot: "/worktree",
    scope: "managedWorktree" as const,
    surface: "interactive" as const,
  }
  await executeProjectEnvironment({ ...input, timeoutSecs: 45 })
  expect(callMock.mock.lastCall?.[1].timeoutSecs).toBe(45)
  await executeProjectEnvironment({ ...input, actionId: "test" })
  expect(callMock.mock.lastCall?.[1].timeoutSecs).toBe(SCRIPT_TIMEOUT_SECS)
})

it("keeps host script selection and keyring values inside the execution host", async () => {
  const result = await executeProjectEnvironment({
    environment,
    executionRoot: "/worktree",
    scope: "managedWorktree",
    surface: "interactive",
  })

  expect(result).toEqual(expect.objectContaining({ success: true, bypassed: false }))
  expect(ensureExecutionPortLease).toHaveBeenCalledWith({
    cwd: "/worktree",
    projectId: environment.projectId,
  })
  expect(ensureExecutionPortLease.mock.invocationCallOrder[0]).toBeLessThan(
    callMock.mock.invocationCallOrder[0]
  )
  expect(callMock).toHaveBeenCalledWith("project_environment_execute", {
    script: { default: "install", byOs: { macos: "pnpm install" } },
    cwd: "/worktree",
    variables: { NODE_ENV: "development" },
    keyringReferences: [{ variable: "API_TOKEN", keyringRef: "project:token" }],
    timeoutSecs: SCRIPT_TIMEOUT_SECS,
    operationId: expect.any(String),
    setup: { key: expect.any(String), join: "waited" },
  })
  // Far more than the Host's 30 seconds, which a dependency install exceeds.
  expect(SCRIPT_TIMEOUT_SECS).toBe(1_800)
  expect(recordRunMock).toHaveBeenLastCalledWith(
    expect.objectContaining({
      environmentId: "env-1",
      status: "succeeded",
      executionRoot: "/worktree",
    })
  )
})

it("returns lease allocation errors without bypassing or executing setup", async () => {
  const error = new Error("portRangeStart/portRangeEnd/portBlockSize exhausted")
  ensureExecutionPortLease.mockRejectedValueOnce(error)
  await expect(
    executeProjectEnvironment({
      environment,
      executionRoot: "/repo",
      scope: "local",
      surface: "interactive",
      bypassOnFailure: true,
    })
  ).resolves.toEqual({ success: false, bypassed: false, error: error.message })
  expect(callMock).not.toHaveBeenCalled()
  expect(recordRunMock).toHaveBeenLastCalledWith(
    expect.objectContaining({
      environmentId: environment.id,
      status: "failed",
      error: error.message,
    })
  )
})

it("returns lease allocation errors for actions without changing setup initialization", async () => {
  const error = new Error("portRangeStart exhausted")
  ensureExecutionPortLease.mockRejectedValueOnce(error)
  await expect(
    executeProjectEnvironment({
      environment,
      executionRoot: "/repo",
      scope: "local",
      surface: "interactive",
      actionId: "test",
    })
  ).resolves.toEqual({ success: false, bypassed: false, error: error.message })
  expect(callMock).not.toHaveBeenCalled()
  expect(recordRunMock).not.toHaveBeenCalled()
})

it("allows only interactive setup failures to be bypassed", async () => {
  callMock.mockResolvedValue({ stdout: "", stderr: "bad", exit_code: 1, timed_out: false })
  await expect(
    executeProjectEnvironment({
      environment,
      executionRoot: "/repo",
      scope: "local",
      surface: "interactive",
      bypassOnFailure: true,
    })
  ).resolves.toEqual(expect.objectContaining({ success: true, bypassed: true }))

  await expect(
    executeProjectEnvironment({
      environment,
      executionRoot: "/repo",
      scope: "local",
      surface: "scheduled",
      bypassOnFailure: true,
    })
  ).resolves.toEqual(expect.objectContaining({ success: false, bypassed: false }))
})

it("executes reusable actions without overwriting setup initialization state", async () => {
  await executeProjectEnvironment({
    environment,
    executionRoot: "/repo",
    scope: "local",
    surface: "interactive",
    actionId: "test",
  })
  expect(callMock).toHaveBeenCalledWith(
    "project_environment_execute",
    expect.objectContaining({ script: { default: "pnpm test" } })
  )
  expect(recordRunMock).not.toHaveBeenCalled()
})

it.each([true, false])(
  "leaves a policy the environment does not have to the Host, in a desktop shell or not (%s)",
  async (desktop) => {
    tauri = desktop
    const input = {
      environment,
      executionRoot: "/repo",
      scope: "local" as const,
      surface: "interactive" as const,
    }
    await executeProjectEnvironment(input)
    await executeProjectEnvironment({ ...input, actionId: "test" })
    for (const [, payload] of callMock.mock.calls) expect(payload.policy).toBeUndefined()

    const policy = { requiredRuntimeCapabilities: [], network: "off" as const }
    await executeProjectEnvironment({ ...input, environment: { ...environment, policy } })
    expect(callMock.mock.lastCall?.[1].policy).toEqual(policy)
  }
)

it("names what failed: the action or the setup", async () => {
  callMock.mockResolvedValue({ stdout: "", stderr: "bad", exit_code: 3, timed_out: false })
  const input = {
    environment,
    executionRoot: "/repo",
    scope: "local" as const,
    surface: "interactive" as const,
  }
  await expect(executeProjectEnvironment({ ...input, actionId: "test" })).resolves.toMatchObject({
    error: "Project environment action exited with code 3",
    stderr: "bad",
  })
  await expect(executeProjectEnvironment(input)).resolves.toMatchObject({
    error: "Project environment setup exited with code 3",
  })
})

describe("stopping a run", () => {
  const native = { stdout: "out", stderr: "err", exit_code: 0, timed_out: false }
  const input = {
    environment,
    executionRoot: "/repo",
    scope: "local" as const,
    surface: "interactive" as const,
    actionId: "test",
  }

  /** Start the action, stop it once it runs, and let `settle` decide how the Host answers. */
  async function stopped(
    answers: Array<{ terminated: boolean } | Error>,
    settle: (finish: (value: unknown) => void, fail: (cause: Error) => void) => void
  ) {
    const controller = new AbortController()
    let finish!: (value: unknown) => void
    let fail!: (cause: Error) => void
    callMock.mockImplementation((name: string) => {
      if (name === "project_environment_execute") {
        return new Promise((resolve, reject) => {
          finish = resolve
          fail = reject
        })
      }
      const answer = answers.shift() ?? { terminated: true }
      return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer)
    })
    const onStopUnconfirmed = jest.fn()
    const running = executeProjectEnvironment({
      ...input,
      signal: controller.signal,
      onStopUnconfirmed,
    })
    await jest.advanceTimersByTimeAsync(0)
    controller.abort()
    await jest.advanceTimersByTimeAsync(0)
    settle(finish, fail)
    return { running, onStopUnconfirmed }
  }

  const cancels = () =>
    callMock.mock.calls.filter(([name]) => name === "project_environment_cancel").length

  beforeEach(() => jest.useFakeTimers())
  afterEach(() => jest.useRealTimers())

  it.each([
    ["finished", { ...native, exit_code: 0 }, { success: true }],
    ["failed", { ...native, exit_code: 2 }, { success: false, exitCode: 2 }],
    [
      "timed out",
      { ...native, exit_code: null, timed_out: true },
      { success: false, timedOut: true },
    ],
  ])(
    "reports a run that %s before the stop reached it as that",
    async (_name, result, expected) => {
      const { running } = await stopped([{ terminated: true }], (finish) => finish(result))
      const outcome = await running
      expect(outcome).toMatchObject(expected)
      expect(outcome.cancelled).toBeUndefined()
    }
  )

  it("asks again until the Host confirms, and says so meanwhile", async () => {
    let finish!: (value: unknown) => void
    const { running, onStopUnconfirmed } = await stopped(
      [new Error("socket closed"), { terminated: false }, { terminated: true }],
      (end) => {
        finish = end
      }
    )
    expect(cancels()).toBe(1)
    expect(onStopUnconfirmed).toHaveBeenCalledTimes(1)
    await jest.advanceTimersByTimeAsync(2_000)
    expect(cancels()).toBe(2)
    expect(onStopUnconfirmed).toHaveBeenCalledTimes(2)
    await jest.advanceTimersByTimeAsync(2_000)
    await jest.advanceTimersByTimeAsync(10_000)
    expect(cancels()).toBe(3)

    finish({ ...native, exit_code: null, cancelled: true })
    await expect(running).resolves.toMatchObject({ success: false, cancelled: true })
  })

  it("does not call a run stopped when the connection breaks before the Host confirms", async () => {
    const { running } = await stopped([new Error("offline")], (_finish, fail) =>
      fail(new Error("offline"))
    )
    const outcome = await running
    expect(outcome).toMatchObject({ success: false, stopUnconfirmed: true, error: "offline" })
    expect(outcome.cancelled).toBeUndefined()
  })

  it("calls it stopped when only the answer to a confirmed stop is lost", async () => {
    const { running } = await stopped([{ terminated: true }], (_finish, fail) =>
      fail(new Error("offline"))
    )
    await expect(running).resolves.toMatchObject({ success: false, cancelled: true })
  })
})

it("uses the default script when the host has no override", () => {
  expect(resolveEnvironmentScript(environment.setupScript, "linux")).toBe("install")
})

describe("setup reuse", () => {
  const reusable: ProjectEnvironment = {
    ...environment,
    setupReuse: { enabled: true, inputs: ["pnpm-lock.yaml"], outputs: ["node_modules"] },
  }
  const input = {
    environment: reusable,
    executionRoot: "/worktree",
    scope: "managedWorktree" as const,
    surface: "scheduled" as const,
  }

  /** Run setup once and hand back the fingerprint it recorded. */
  async function recordedFingerprint(): Promise<string> {
    await executeProjectEnvironment(input)
    const finished = recordRunMock.mock.calls
      .map((call) => call[0])
      .filter((record) => record.status === "succeeded")
      .pop()
    expect(finished?.fingerprint).toEqual(expect.any(String))
    return finished.fingerprint
  }

  function storedRun(
    fingerprint: string,
    status: ProjectEnvironmentRun["status"] = "succeeded"
  ): ProjectEnvironmentRun {
    return {
      id: "run-1",
      environmentId: reusable.id,
      projectId: reusable.projectId,
      status,
      scope: "managedWorktree",
      executionRoot: "/worktree",
      hostKey: "local",
      startedAt: 1,
      completedAt: 2,
      exitCode: 0,
      fingerprint,
    }
  }

  beforeEach(() => {
    workspaceFiles = { "pnpm-lock.yaml": "lock-v1" }
    workspacePaths = new Set(["node_modules"])
  })

  it("records a fingerprint on success and skips the next identical setup", async () => {
    const fingerprint = await recordedFingerprint()
    callMock.mockClear()
    recordRunMock.mockClear()
    listRunsMock.mockResolvedValue([storedRun(fingerprint)])

    const result = await executeProjectEnvironment(input)

    expect(result).toEqual({ success: true, bypassed: false, exitCode: 0, reused: true })
    expect(callMock).not.toHaveBeenCalled()
    // A reuse is not a setup and leaves the history alone.
    expect(recordRunMock).not.toHaveBeenCalled()
  })

  it("runs again when an input changes", async () => {
    const fingerprint = await recordedFingerprint()
    listRunsMock.mockResolvedValue([storedRun(fingerprint)])
    workspaceFiles = { "pnpm-lock.yaml": "lock-v2" }
    callMock.mockClear()

    const result = await executeProjectEnvironment(input)

    expect(result.reused).toBeUndefined()
    expect(callMock).toHaveBeenCalledTimes(1)
  })

  it("runs again when a declared output is gone", async () => {
    const fingerprint = await recordedFingerprint()
    listRunsMock.mockResolvedValue([storedRun(fingerprint)])
    workspacePaths = new Set()
    callMock.mockClear()

    await executeProjectEnvironment(input)

    expect(callMock).toHaveBeenCalledTimes(1)
  })

  it("runs again after a failed setup in the same root", async () => {
    const fingerprint = await recordedFingerprint()
    listRunsMock.mockResolvedValue([storedRun(fingerprint, "failed")])
    callMock.mockClear()

    await executeProjectEnvironment(input)

    expect(callMock).toHaveBeenCalledTimes(1)
  })

  it("always runs when forced", async () => {
    const fingerprint = await recordedFingerprint()
    listRunsMock.mockResolvedValue([storedRun(fingerprint)])
    callMock.mockClear()

    await executeProjectEnvironment({ ...input, force: true })

    expect(callMock).toHaveBeenCalledTimes(1)
  })

  it("does not record a fingerprint for a failed setup", async () => {
    callMock.mockResolvedValue({ stdout: "", stderr: "", exit_code: 1, timed_out: false })

    await executeProjectEnvironment(input)

    const failed = recordRunMock.mock.calls.map((call) => call[0]).pop()
    expect(failed.status).toBe("failed")
    expect(failed).not.toHaveProperty("fingerprint")
  })

  it("never reuses for an environment that did not opt in", async () => {
    const fingerprint = await recordedFingerprint()
    listRunsMock.mockClear().mockResolvedValue([storedRun(fingerprint)])
    callMock.mockClear()

    await executeProjectEnvironment({ ...input, environment: environment })

    expect(callMock).toHaveBeenCalledTimes(1)
    expect(listRunsMock).not.toHaveBeenCalled()
  })
})

describe("concurrent setups in one root", () => {
  const input = {
    environment,
    executionRoot: "/worktree",
    scope: "managedWorktree" as const,
    surface: "scheduled" as const,
  }
  const reusable: ProjectEnvironment = {
    ...environment,
    setupReuse: { enabled: true, inputs: ["pnpm-lock.yaml"], outputs: ["node_modules"] },
  }

  /** A window has its own copy of every module, so it knows nothing of the other. */
  function openWindow() {
    let executor!: typeof import("./executor")
    jest.isolateModules(() => {
      executor = jest.requireActual<typeof import("./executor")>("./executor")
    })
    return executor.executeProjectEnvironment
  }

  it.each([
    ["without reuse", environment],
    ["with reuse", reusable],
  ])("runs two equal setups from two windows once (%s)", async (_name, shared) => {
    workspaceFiles = { "pnpm-lock.yaml": "lock-v1" }
    const ran = directoryHost(async () => {
      workspacePaths.add("node_modules")
    })
    const results = await Promise.all(
      [openWindow(), openWindow()].map((execute) => execute({ ...input, environment: shared }))
    )
    expect(ran).toEqual(["install"])
    expect(results).toEqual([
      expect.objectContaining({ success: true }),
      { success: true, bypassed: false, exitCode: 0, joined: true },
    ])
    // Both windows can now skip the next one.
    const succeeded = recordRunMock.mock.calls
      .map(([record]) => record)
      .filter((record) => record.status === "succeeded")
    expect(succeeded).toHaveLength(2)
    expect(succeeded[0].fingerprint).toBe(succeeded[1].fingerprint)
  })

  it("runs again when the equal setup's outputs are not there", async () => {
    workspaceFiles = { "pnpm-lock.yaml": "lock-v1" }
    const ran = directoryHost(async () => {
      if (ran.length === 2) workspacePaths.add("node_modules")
    })
    const run = () => executeProjectEnvironment({ ...input, environment: reusable })
    const [, second] = await Promise.all([run(), run()])
    expect(second).toMatchObject({ success: true })
    expect(second.joined).toBeUndefined()
    expect(ran).toEqual(["install", "install"])
    expect(callMock.mock.lastCall?.[1].setup).toMatchObject({ join: "any", seen: "setup-1" })
  })

  it("makes its own attempt after an equal setup fails, and when forced", async () => {
    const ran = directoryHost(async () => (ran.length === 1 ? { exit_code: 1 } : {}))
    const [first, second, forced] = await Promise.all([
      executeProjectEnvironment(input),
      executeProjectEnvironment(input),
      executeProjectEnvironment({ ...input, force: true }),
    ])
    expect([first.success, second.success, forced.success]).toEqual([false, true, true])
    expect(second.joined).toBeUndefined()
    expect(forced.joined).toBeUndefined()
    expect(ran).toHaveLength(3)
  })

  it("does not join a setup with a different definition", async () => {
    const ran = directoryHost(async () => ({}))
    const [, second] = await Promise.all([
      executeProjectEnvironment(input),
      executeProjectEnvironment({
        ...input,
        environment: { ...environment, variables: { NODE_ENV: "test" } },
      }),
    ])
    expect(second.joined).toBeUndefined()
    expect(ran).toHaveLength(2)
  })
})

describe("bootstrap Agent initialization", () => {
  const bootstrapEnvironment: ProjectEnvironment = {
    ...environment,
    keyringReferences: [{ variable: "BOOTSTRAP_KEY", keyringRef: "provider:test" }],
    bootstrapAgent: {
      enabled: true,
      task: "Repair $(literal) 'quoted' dependencies",
      baseUrl: "https://api.example.com/v1",
      model: "test-model",
      apiKeyEnv: "BOOTSTRAP_KEY",
      checks: [{ name: "ready", command: "test -d node_modules" }],
    },
  }
  const input = {
    environment: bootstrapEnvironment,
    executionRoot: "/repo",
    scope: "local" as const,
    surface: "scheduled" as const,
  }

  it("launches before full runtime, retains host policy and sends literal config only in variables", async () => {
    await executeProjectEnvironment({
      ...input,
      environment: {
        ...bootstrapEnvironment,
        policy: { requiredRuntimeCapabilities: [], network: "off", requireSandbox: true },
      },
    })
    const args = callMock.mock.calls[0][1]
    expect(args.cwd).toBe("/repo")
    expect(args.policy).toEqual({
      requiredRuntimeCapabilities: [],
      network: "off",
      requireSandbox: true,
    })
    expect(args.keyringReferences).toEqual(bootstrapEnvironment.keyringReferences)
    expect(args.timeoutSecs).toBe(605)
    expect(args.script.byOs.macos).toContain("init --config-env COGNIA_BOOTSTRAP_CONFIG")
    expect(args.script.default).not.toContain("Repair")
    expect(JSON.parse(args.variables.COGNIA_BOOTSTRAP_CONFIG_MACOS)).toMatchObject({
      task: bootstrapEnvironment.bootstrapAgent!.task,
      setupCommand: "pnpm install",
    })
  })

  it("propagates manual force and preserves the CLI cleanup budget", async () => {
    await executeProjectEnvironment({ ...input, force: true, timeoutSecs: 1 })
    const args = callMock.mock.calls[0][1]
    expect(args.timeoutSecs).toBe(605)
    expect(args.script.byOs.linux).toContain("--force")
    expect(args.script.default).toContain("--force")
  })

  describe("Prompt Center override", () => {
    const nativePrompt = BOOTSTRAP_SYSTEM_PROMPTS.native
    const publish = (
      rows: Array<{ scope: "account" | "workspace"; targetId: string; body: string }>
    ) =>
      __setPromptOverrideSnapshotForTests(
        buildPromptOverrideSnapshot(
          "test-db",
          rows.map((row, index) => ({
            bindingId: `pob-${index}`,
            promptId: nativePrompt.id,
            revisionId: `por-${index}`,
            contractVersion: nativePrompt.contractVersion,
            ...row,
          }))
        )
      )
    const sentConfig = () =>
      JSON.parse(callMock.mock.calls[0][1].variables.COGNIA_BOOTSTRAP_CONFIG) as Record<
        string,
        unknown
      >

    afterEach(() => __setPromptOverrideSnapshotForTests(null))

    it("sends no system prompt without an override, so the runtime keeps its default", async () => {
      publish([])
      await executeProjectEnvironment(input)
      expect(sentConfig()).not.toHaveProperty("systemPrompt")
    })

    it("sends the environment workspace's override", async () => {
      publish([
        { scope: "account", targetId: "", body: "Account bootstrap rules." },
        { scope: "workspace", targetId: environment.projectId, body: "Workspace bootstrap rules." },
      ])
      await executeProjectEnvironment(input)
      expect(sentConfig()).toMatchObject({ systemPrompt: "Workspace bootstrap rules." })
    })

    it("keeps the environment's own system prompt over an override", async () => {
      publish([{ scope: "account", targetId: "", body: "Account bootstrap rules." }])
      await executeProjectEnvironment({
        ...input,
        environment: {
          ...bootstrapEnvironment,
          bootstrapAgent: { ...bootstrapEnvironment.bootstrapAgent!, systemPrompt: "Own rules." },
        },
      })
      expect(sentConfig()).toMatchObject({ systemPrompt: "Own rules." })
    })
  })

  it("runs with an empty setup script and never intercepts actions", async () => {
    await executeProjectEnvironment({
      ...input,
      environment: { ...bootstrapEnvironment, setupScript: { default: "" } },
    })
    expect(callMock).toHaveBeenCalledTimes(1)
    expect(
      JSON.parse(callMock.mock.calls[0][1].variables.COGNIA_BOOTSTRAP_CONFIG)
    ).not.toHaveProperty("setupCommand")
    callMock.mockClear()
    await executeProjectEnvironment({ ...input, actionId: "test" })
    expect(callMock.mock.calls[0][1]).toMatchObject({
      script: { default: "pnpm test" },
      variables: environment.variables,
    })
  })

  it("leaves ordinary execution unchanged when bootstrap is disabled", async () => {
    await executeProjectEnvironment({
      ...input,
      environment: {
        ...bootstrapEnvironment,
        bootstrapAgent: { ...bootstrapEnvironment.bootstrapAgent!, enabled: false },
      },
    })
    expect(callMock.mock.calls[0][1]).toMatchObject({
      script: environment.setupScript,
      variables: environment.variables,
    })
    expect(callMock.mock.calls[0][1].timeoutSecs).toBe(SCRIPT_TIMEOUT_SECS)
  })

  it.each([
    { stdout: "Agent says ready", stderr: "", exit_code: 1, timed_out: false },
    { stdout: "Agent says ready", stderr: "", exit_code: 0, timed_out: true },
  ])("accepts only a checked zero exit without timeout", async (result) => {
    callMock.mockResolvedValue(result)
    expect((await executeProjectEnvironment(input)).success).toBe(false)
    expect(recordRunMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ environmentId: "env-1", status: "failed" })
    )
  })

  it("rejects scheduled bypass and fails closed on an invalid stored definition", async () => {
    expect((await executeProjectEnvironment({ ...input, bypassOnFailure: true })).success).toBe(
      false
    )
    expect(callMock).not.toHaveBeenCalled()
    const result = await executeProjectEnvironment({
      ...input,
      environment: { ...bootstrapEnvironment, keyringReferences: [] },
    })
    expect(result.success).toBe(false)
    expect(callMock).not.toHaveBeenCalled()
  })

  it("invalidates successful reuse when bootstrap settings change", async () => {
    const reusable = {
      ...bootstrapEnvironment,
      setupReuse: { enabled: true, inputs: [], outputs: [] },
    }
    await executeProjectEnvironment({ ...input, environment: reusable })
    const previous = recordRunMock.mock.calls.at(-1)![0]
    listRunsMock.mockResolvedValue([previous])
    callMock.mockClear()
    expect(
      (await executeProjectEnvironment({ ...input, environment: reusable })).reused
    ).toBeUndefined()
    expect(callMock.mock.calls.at(-1)![1].script.default).not.toContain("--force")
    callMock.mockClear()
    await executeProjectEnvironment({
      ...input,
      environment: {
        ...reusable,
        bootstrapAgent: { ...reusable.bootstrapAgent!, model: "new-model" },
      },
    })
    expect(callMock).toHaveBeenCalledTimes(1)
    expect(callMock.mock.calls[0][1].script.default).toContain("--force")
  })

  it("hashes bootstrap inputs, forces setup when their content changes and always runs readiness", async () => {
    const configured: ProjectEnvironment = {
      ...bootstrapEnvironment,
      bootstrapAgent: {
        ...bootstrapEnvironment.bootstrapAgent!,
        reuse: { inputs: ["package.json"], outputs: ["node_modules"] },
      },
    }
    workspaceFiles = { "package.json": "v1" }
    workspacePaths.add("node_modules")
    await executeProjectEnvironment({ ...input, environment: configured })
    const previous = recordRunMock.mock.calls.at(-1)![0]
    expect(previous.fingerprint).toEqual(expect.any(String))
    listRunsMock.mockResolvedValue([previous])
    callMock.mockClear()
    await executeProjectEnvironment({ ...input, environment: configured })
    expect(callMock).toHaveBeenCalledTimes(1)
    expect(callMock.mock.calls.at(-1)![1].script.default).not.toContain("--force")
    workspaceFiles["package.json"] = "v2"
    await executeProjectEnvironment({ ...input, environment: configured })
    expect(callMock.mock.calls.at(-1)![1].script.default).toContain("--force")
    expect(recordRunMock.mock.calls.at(-1)![0].fingerprint).not.toBe(previous.fingerprint)
  })

  it("forces setup for absent bootstrap outputs and prior success without a fingerprint", async () => {
    const configured: ProjectEnvironment = {
      ...bootstrapEnvironment,
      bootstrapAgent: {
        ...bootstrapEnvironment.bootstrapAgent!,
        reuse: { outputs: ["node_modules"] },
      },
    }
    await executeProjectEnvironment({ ...input, environment: configured })
    const previous = recordRunMock.mock.calls.at(-1)![0]
    listRunsMock.mockResolvedValue([previous])
    await executeProjectEnvironment({ ...input, environment: configured })
    expect(callMock.mock.calls.at(-1)![1].script.default).toContain("--force")
    workspacePaths.add("node_modules")
    listRunsMock.mockResolvedValue([{ ...previous, fingerprint: undefined }])
    await executeProjectEnvironment({ ...input, environment: configured })
    expect(callMock.mock.calls.at(-1)![1].script.default).toContain("--force")
  })

  it("fails closed on bootstrap fingerprint I/O and invalid imported paths", async () => {
    const configured: ProjectEnvironment = {
      ...bootstrapEnvironment,
      bootstrapAgent: {
        ...bootstrapEnvironment.bootstrapAgent!,
        reuse: { inputs: ["package.json"] },
      },
    }
    workspaceStatFails = true
    await executeProjectEnvironment({ ...input, environment: configured })
    expect(callMock.mock.calls.at(-1)![1].script.default).toContain("--force")
    callMock.mockClear()
    const result = await executeProjectEnvironment({
      ...input,
      environment: {
        ...configured,
        bootstrapAgent: { ...configured.bootstrapAgent!, reuse: { inputs: ["C:\\outside"] } },
      },
    })
    expect(result).toMatchObject({ success: false, bootstrapValidationCode: "reuse" })
    expect(callMock).not.toHaveBeenCalled()
    expect(recordRunMock.mock.calls.at(-1)![0].status).toBe("failed")
  })

  it("runs fresh readiness for each of two simultaneous bootstrap requests", async () => {
    const ran = directoryHost(async () => ({}))
    const results = await Promise.all([
      executeProjectEnvironment(input),
      executeProjectEnvironment(input),
    ])
    for (const result of results) {
      expect(result.success).toBe(true)
      expect(result.joined).toBeUndefined()
    }
    expect(ran).toHaveLength(2)
  })
})

describe("mise install (ADR-0147, 2026-11-08 amendment)", () => {
  const MISE_TOML = '[tools]\nnode = "22"\n'
  const input = {
    environment,
    executionRoot: "/worktree",
    scope: "managedWorktree" as const,
    surface: "scheduled" as const,
  }

  async function digestOf(files: Record<string, string>): Promise<string> {
    const read = await readMiseFiles("/worktree", {
      readFile: async (_root, relPath) => {
        if (!(relPath in files)) throw new Error("missing")
        return files[relPath]!
      },
      sha256Hex: async (value) => createHash("sha256").update(value).digest("hex"),
    })
    return read!.digest
  }

  async function accept(files: Record<string, string>) {
    projectsMock = [
      {
        id: environment.projectId,
        roots: [{ id: "r1", path: "/repo", isPrimary: true }],
        workspaceProvisioning: {
          accepted: [miseStepId(await digestOf(files))],
          reviewed: [miseStepId(await digestOf(files))],
        },
      },
    ]
  }

  const requests = () => callMock.mock.calls.map(([, args]) => args as Record<string, unknown>)

  it.each(["setup", "mise"])(
    "keeps a cancelled scheduled %s in flight until a lost reply is reconciled",
    async (step) => {
      if (step === "mise") {
        workspaceFiles = { "mise.toml": MISE_TOML }
        await accept(workspaceFiles)
      }
      jest.useFakeTimers()
      try {
        const controller = new AbortController()
        const onStopUnconfirmed = jest.fn()
        let fail!: (error: Error) => void
        callMock
          .mockImplementationOnce(
            () =>
              new Promise((_resolve, reject) => {
                fail = reject
              })
          )
          .mockResolvedValueOnce({ terminated: false })
          .mockResolvedValueOnce({ terminated: true })
        let settled = false
        const run = executeProjectEnvironment({
          ...input,
          signal: controller.signal,
          onStopUnconfirmed,
        }).finally(() => {
          settled = true
        })
        await jest.advanceTimersByTimeAsync(0)
        const { mise, operationId } = callMock.mock.calls[0][1]
        expect(Boolean(mise)).toBe(step === "mise")
        controller.abort()
        fail(new Error("execute reply lost"))
        await jest.advanceTimersByTimeAsync(1_999)
        expect(settled).toBe(false)
        expect(onStopUnconfirmed).toHaveBeenCalledTimes(1)
        await jest.advanceTimersByTimeAsync(1)
        await expect(run).resolves.toMatchObject({ success: false, cancelled: true })
        expect(callMock.mock.calls.slice(1)).toEqual([
          ["project_environment_cancel", { operationId }],
          ["project_environment_cancel", { operationId }],
        ])
        expect(jest.getTimerCount()).toBe(0)
      } finally {
        jest.useRealTimers()
      }
    }
  )

  it("never runs before the user accepted these exact files, and says so", async () => {
    workspaceFiles = { "mise.toml": MISE_TOML }
    projectsMock = [{ id: environment.projectId, roots: [], workspaceProvisioning: undefined }]

    const result = await executeProjectEnvironment(input)

    expect(requests()).toEqual([expect.not.objectContaining({ mise: expect.anything() })])
    expect(result.notices).toEqual(["miseNotApproved"])
    expect(recordRunMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        environmentId: environment.id,
        status: "succeeded",
        notices: ["miseNotApproved"],
      })
    )
  })

  it("sends the approved mise snapshot with the script, for one turn", async () => {
    workspaceFiles = { "mise.toml": MISE_TOML, "mise.lock": "lock" }
    await accept(workspaceFiles)
    workspaceFiles[".mise.toml"] = '[tools]\nnode = "24"\n'

    const variables = { ...environment.variables, MISE_NODE_VERSION: "24" }
    const result = await executeProjectEnvironment({
      ...input,
      environment: { ...environment, variables },
    })

    expect(result).toEqual(expect.objectContaining({ success: true }))
    expect(result.notices).toBeUndefined()
    expect(result.nothingToRun).toBeUndefined()
    expect(requests()).toEqual([
      expect.objectContaining({
        script: environment.setupScript,
        variables,
        mise: { config: MISE_TOML, lockfile: "lock", timeoutSecs: SCRIPT_TIMEOUT_SECS },
      }),
    ])
  })

  it("says that nothing ran when there is no script, and why the tools were left out", async () => {
    const empty = { ...input, environment: { ...environment, setupScript: { default: "" } } }
    await expect(executeProjectEnvironment(empty)).resolves.toEqual({
      success: true,
      bypassed: false,
      nothingToRun: true,
    })
    workspaceFiles = { "mise.toml": MISE_TOML }
    projectsMock = [{ id: environment.projectId, roots: [], workspaceProvisioning: undefined }]
    await expect(executeProjectEnvironment(empty)).resolves.toMatchObject({
      nothingToRun: true,
      notices: ["miseNotApproved"],
    })
    expect(requests()).toEqual([])
    expect(recordRunMock).not.toHaveBeenCalled()
  })

  it("skips with a notice when the workspace is not trusted", async () => {
    workspaceFiles = { "mise.toml": MISE_TOML }
    await accept(workspaceFiles)
    restrictedMock = true

    const result = await executeProjectEnvironment(input)

    expect(requests()).toEqual([expect.not.objectContaining({ mise: expect.anything() })])
    expect(result.notices).toEqual(["miseUntrusted"])
  })

  it("passes on why the Host skipped mise, and does not cache the skipped install", async () => {
    workspaceFiles = { "mise.toml": MISE_TOML }
    await accept(workspaceFiles)
    callMock.mockResolvedValueOnce({
      stdout: "",
      stderr: "",
      exit_code: 0,
      timed_out: false,
      mise_notice: "miseMissing",
    })

    const result = await executeProjectEnvironment({
      ...input,
      environment: {
        ...environment,
        setupReuse: { enabled: true, inputs: ["mise.toml"], outputs: [] },
      },
    })

    expect(result).toEqual(expect.objectContaining({ success: true, notices: ["miseMissing"] }))
    expect(recordRunMock.mock.calls.at(-1)?.[0]).not.toHaveProperty("fingerprint")
  })

  it.each([
    [{ exit_code: 2, timed_out: false }, "mise install exited with code 2"],
    [{ exit_code: null, timed_out: true }, "mise install timed out"],
  ])("names mise install when setup ended there (%j)", async (outcome, error) => {
    workspaceFiles = { "mise.toml": MISE_TOML }
    await accept(workspaceFiles)
    callMock.mockResolvedValueOnce({
      stdout: "",
      stderr: "boom",
      ...outcome,
      ended_in_mise: true,
    })

    const result = await executeProjectEnvironment(input)

    expect(result).toEqual(expect.objectContaining({ success: false, error, stderr: "boom" }))
  })

  it("runs the step alone for an environment with no setup script", async () => {
    workspaceFiles = { "mise.toml": MISE_TOML }
    await accept(workspaceFiles)

    const result = await executeProjectEnvironment({
      ...input,
      environment: { ...environment, setupScript: { default: "" } },
    })

    expect(result).toEqual(expect.objectContaining({ success: true }))
    expect(requests()).toEqual([
      expect.objectContaining({
        script: { default: "" },
        mise: { config: MISE_TOML, timeoutSecs: SCRIPT_TIMEOUT_SECS },
      }),
    ])
  })

  it("never runs it for an action", async () => {
    workspaceFiles = { "mise.toml": MISE_TOML }
    await accept(workspaceFiles)

    await executeProjectEnvironment({ ...input, surface: "interactive", actionId: "test" })

    expect(requests()).toEqual([expect.objectContaining({ script: { default: "pnpm test" } })])
    expect(requests()[0]).not.toHaveProperty("mise")
    expect(requests()[0]).not.toHaveProperty("setup")
  })

  it("fingerprints a reusable setup over the mise files too", async () => {
    const reusable: ProjectEnvironment = {
      ...environment,
      setupReuse: { enabled: true, inputs: ["pnpm-lock.yaml"], outputs: [] },
    }
    const fingerprintFor = async (lock: string) => {
      workspaceFiles = { "pnpm-lock.yaml": "p", "mise.toml": MISE_TOML, "mise.lock": lock }
      await accept(workspaceFiles)
      recordRunMock.mockClear()
      await executeProjectEnvironment({ ...input, environment: reusable })
      return recordRunMock.mock.calls.map((call) => call[0]).pop()?.fingerprint
    }
    const first = await fingerprintFor("lock-1")
    const second = await fingerprintFor("lock-2")
    expect(first).toEqual(expect.any(String))
    expect(second).toEqual(expect.any(String))
    expect(second).not.toBe(first)
  })
})

it("S2 never bypasses a producer egress denial before native setup", async () => {
  const result = await executeProjectEnvironment({
    environment,
    executionRoot: "/s2-denied",
    scope: "local",
    surface: "interactive",
    bypassOnFailure: true,
    credentialContext: { personalEgressBlocked: true },
  })
  expect(result).toMatchObject({ success: false, bypassed: false })
  expect(callMock).not.toHaveBeenCalled()
})

describe("audit regressions (F1, F2, F3, F5, F7)", () => {
  const reusable: ProjectEnvironment = {
    ...environment,
    setupReuse: { enabled: true, inputs: ["pnpm-lock.yaml"], outputs: ["node_modules"] },
  }

  function endpoint(id: string): RemoteHostEndpoint {
    return {
      remoteHost: { id, label: id },
      baseUrl: `https://${id}.example`,
      deviceId: `dev-${id}`,
      devicePrivateKeyJwk: { kty: "EC" },
      deviceKeyThumbprint: `thumb-${id}`,
      serverVersion: "4",
    }
  }

  function remoteTransport(call: jest.Mock): Transport {
    return {
      call: call as unknown as Transport["call"],
      subscribe: jest.fn(() => () => undefined),
    }
  }

  /** A Host that approves this device at once and then runs what it is sent. */
  function approvingHost(
    answer: () => object = () => ({ stdout: "", stderr: "", exit_code: 0, timed_out: false }),
    leaseMs = 30 * 60_000
  ): jest.Mock {
    let leases = 0
    return jest.fn(async (name: string) =>
      name === "host_admin_lease_issue"
        ? { token: `lease-${++leases}`, operations: [], expiresAt: Date.now() + leaseMs }
        : answer()
    )
  }

  it("F1: does not join an equal setup when a tracked input file changed meanwhile", async () => {
    workspaceFiles = { "pnpm-lock.yaml": "lock-v1" }
    const ran = directoryHost(async () => {
      workspacePaths.add("node_modules")
      if (ran.length === 1) workspaceFiles["pnpm-lock.yaml"] = "lock-v2"
    })
    const req = {
      environment: reusable,
      executionRoot: "/repo-f1",
      scope: "local" as const,
      surface: "scheduled" as const,
    }
    const [firstResult, secondResult] = await Promise.all([
      executeProjectEnvironment(req),
      executeProjectEnvironment(req),
    ])

    expect(firstResult.success).toBe(true)
    expect(secondResult.success).toBe(true)
    expect(secondResult.joined).toBeUndefined()
    expect(ran).toHaveLength(2)
    // First run observed lockfile mutation mid-flight so it must not stamp a stale fingerprint.
    const records = recordRunMock.mock.calls.map((call) => call[0])
    const succeededRecords = records.filter((record) => record.status === "succeeded")
    expect(succeededRecords[0]).not.toHaveProperty("fingerprint")
    expect(succeededRecords[1].fingerprint).toEqual(expect.any(String))
  })

  it("F2: does not reuse an earlier success when a later running attempt never settled", async () => {
    workspaceFiles = { "pnpm-lock.yaml": "lock-v1" }
    workspacePaths = new Set(["node_modules"])
    const req = {
      environment: reusable,
      executionRoot: "/repo-f2",
      scope: "local" as const,
      surface: "scheduled" as const,
    }
    await executeProjectEnvironment(req)
    const succeeded = recordRunMock.mock.calls
      .map((call) => call[0])
      .find((record) => record.status === "succeeded")
    expect(succeeded?.fingerprint).toEqual(expect.any(String))

    listRunsMock.mockResolvedValue([
      {
        ...succeeded,
        id: "crashed-attempt",
        status: "running",
        startedAt: succeeded.completedAt + 100,
        completedAt: undefined,
        fingerprint: undefined,
      },
      succeeded,
    ])
    callMock.mockClear()

    const result = await executeProjectEnvironment(req)
    expect(result.reused).toBeUndefined()
    expect(callMock).toHaveBeenCalledTimes(1)
  })

  it("F3: an equal setup of another profile, scope and path alias answers this one", async () => {
    const ran = directoryHost(async () => ({}))
    const [first, second] = await Promise.all([
      executeProjectEnvironment({
        environment,
        executionRoot: "/repo-f3",
        scope: "local",
        surface: "scheduled",
      }),
      executeProjectEnvironment({
        environment: { ...environment, id: "env-2" },
        executionRoot: "/repo-f3/",
        scope: "managedWorktree",
        surface: "scheduled",
      }),
    ])
    expect(first.success).toBe(true)
    expect(second).toMatchObject({ success: true, joined: true })
    expect(ran).toHaveLength(1)
    // Each profile keeps its own record of being set up.
    expect(recordRunMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        environmentId: "env-2",
        status: "succeeded",
        scope: "managedWorktree",
      })
    )
  })

  it("F5: forwards AbortSignal cancellation with operationId, records cancelled without bypass, and exposes output flags", async () => {
    const controller = new AbortController()
    let releaseExec!: (value: unknown) => void
    let sentOperationId: string | undefined
    callMock.mockImplementation((name: string, args: Record<string, unknown>) => {
      if (name === "project_environment_execute") {
        sentOperationId = args.operationId as string | undefined
        return new Promise((resolve) => {
          releaseExec = resolve
        })
      }
      if (name === "project_environment_cancel") {
        releaseExec({
          stdout: "partial",
          stderr: "terminated",
          exit_code: null,
          timed_out: false,
          cancelled: true,
          stdout_truncated: true,
          stderr_truncated: true,
        })
        return Promise.resolve({ cancelled: true, terminated: true })
      }
      return Promise.resolve({})
    })

    const running = executeProjectEnvironment({
      environment,
      executionRoot: "/repo-f5",
      scope: "local",
      surface: "interactive",
      bypassOnFailure: true,
      signal: controller.signal,
    })

    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(sentOperationId).toEqual(expect.any(String))
    controller.abort()

    const result = await running
    expect(callMock).toHaveBeenCalledWith("project_environment_cancel", {
      operationId: sentOperationId,
    })
    expect(result).toMatchObject({
      success: false,
      bypassed: false,
      cancelled: true,
      stdout: "partial",
      stderr: "terminated",
      stdoutTruncated: true,
      stderrTruncated: true,
    })
    expect(recordRunMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        environmentId: environment.id,
        status: "cancelled",
        hostKey: "local",
      })
    )
    expect(recordRunMock.mock.calls.at(-1)?.[0]).not.toHaveProperty("fingerprint")
  })

  it("F5: stops a setup that waits for its turn, and leaves the running one alone", async () => {
    const answers = new Map<string, (value: unknown) => void>()
    callMock.mockImplementation((name: string, { operationId }: { operationId: string }) => {
      if (name === "project_environment_execute") {
        return new Promise((resolve) => answers.set(operationId, resolve))
      }
      answers.get(operationId)?.({ stdout: "", stderr: "", exit_code: null, cancelled: true })
      return Promise.resolve({ cancelled: true, terminated: true })
    })
    const req = {
      environment,
      executionRoot: "/repo-f5-queue",
      scope: "local" as const,
      surface: "interactive" as const,
    }
    const first = executeProjectEnvironment(req)
    const controller = new AbortController()
    const queued = executeProjectEnvironment({ ...req, signal: controller.signal })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(answers.size).toBe(2)
    controller.abort()

    await expect(queued).resolves.toMatchObject({
      success: false,
      bypassed: false,
      cancelled: true,
    })
    const [running] = answers.values()
    running({ stdout: "", stderr: "", exit_code: 0, timed_out: false })
    await expect(first).resolves.toMatchObject({ success: true })
  })

  it("F7: does not reuse Host A setup history when executing on Host B at the same path", async () => {
    workspaceFiles = { "pnpm-lock.yaml": "lock-v1" }
    workspacePaths = new Set(["node_modules"])
    const hostACall = approvingHost()
    const hostBCall = approvingHost()

    setActiveRemoteEndpoint(endpoint("host-a"))
    setActiveRemoteTransport(remoteTransport(hostACall))
    const req = {
      environment: reusable,
      executionRoot: "/shared/repo",
      scope: "local" as const,
      surface: "scheduled" as const,
    }
    await executeProjectEnvironment(req)
    const hostASucceeded = recordRunMock.mock.calls
      .map((call) => call[0])
      .find((record) => record.status === "succeeded")
    expect(hostASucceeded?.hostKey).toBe("remote:host-a")

    listRunsMock.mockResolvedValue([hostASucceeded])
    setActiveRemoteEndpoint(endpoint("host-b"))
    setActiveRemoteTransport(remoteTransport(hostBCall))

    const hostBResult = await executeProjectEnvironment(req)
    expect(hostBResult.reused).toBeUndefined()
    expect(
      hostBCall.mock.calls.filter(([name]) => name === "project_environment_execute")
    ).toHaveLength(1)
  })

  describe("a run on a Host this device does not own", () => {
    const run = (overrides: object = {}) =>
      executeProjectEnvironment({
        environment,
        executionRoot: "/remote-repo",
        scope: "local",
        surface: "interactive",
        ...overrides,
      })
    const drive = (call: jest.Mock) => {
      setActiveRemoteEndpoint(endpoint("host-a"))
      setActiveRemoteTransport(remoteTransport(call))
    }

    it("is approved first, and says so with every call", async () => {
      let asked = 0
      const call = approvingHost(() => ({
        stdout: "",
        stderr: "",
        exit_code: 0,
        timed_out: false,
        pending: ++asked < 3,
      }))
      drive(call)
      await expect(run()).resolves.toMatchObject({ success: true })
      expect(call.mock.calls[0]).toEqual([
        "host_admin_lease_issue",
        { operations: ["project_environment_execute"], ttlSeconds: 1800 },
      ])
      const calls = call.mock.calls.slice(1)
      expect(calls).toHaveLength(3)
      for (const [name, args] of calls) {
        expect(name).toBe("project_environment_execute")
        expect(args).toMatchObject({ adminLease: "lease-1" })
      }
    })

    it("gets a new approval before the one it has runs out", async () => {
      let asked = 0
      const call = approvingHost(
        () => ({
          stdout: "",
          stderr: "",
          exit_code: 0,
          timed_out: false,
          pending: ++asked < 2,
        }),
        1_000
      )
      drive(call)
      await run()
      expect(
        call.mock.calls
          .filter(([name]) => name === "project_environment_execute")
          .map(([, args]) => args.adminLease)
      ).toEqual(["lease-2", "lease-3"])
    })

    it.each([{}, { bypassOnFailure: true }])(
      "has not run and records nothing while nobody approved it (%j)",
      async (options) => {
        const call = jest
          .fn()
          .mockRejectedValue(new Error("REMOTE_CONSENT_REQUIRED: ask on the host (code K7Q2)"))
        drive(call)
        await expect(run(options)).resolves.toMatchObject({
          success: false,
          bypassed: false,
          needsApproval: { consentCode: "K7Q2" },
        })
        expect(call).toHaveBeenCalledTimes(1)
        expect(recordRunMock).not.toHaveBeenCalled()
      }
    )

    it("asks nobody for a run that was stopped before it began", async () => {
      const call = approvingHost()
      drive(call)
      await expect(run({ signal: AbortSignal.abort() })).resolves.toMatchObject({ cancelled: true })
      expect(call).not.toHaveBeenCalled()
    })
  })

  it("F7: fails closed without bypassing when a paired client switches Hosts mid-flight", async () => {
    setActiveRuntimeTargetContext("acct-01", "host-a", 1)
    callMock.mockImplementationOnce(approvingHost())
    ensureExecutionPortLease.mockImplementationOnce(async () => {
      setActiveRuntimeTargetContext("acct-01", "host-b", 2)
      return null
    })

    const result = await executeProjectEnvironment({
      environment,
      executionRoot: "/paired-repo",
      scope: "local",
      surface: "interactive",
      bypassOnFailure: true,
    })

    expect(result.success).toBe(false)
    expect(result.bypassed).toBe(false)
    expect(result.error).toMatch(/no longer the connected one/)
    expect(callMock.mock.calls.map(([name]) => name)).toEqual(["host_admin_lease_issue"])
  })

  it("F21: invalidates setup reuse when a referenced Host secret rotates or becomes missing", async () => {
    const withSecret: ProjectEnvironment = {
      ...environment,
      id: "env-f21",
      keyringReferences: [{ variable: "API_TOKEN", keyringRef: "api_token" }],
      setupReuse: { enabled: true, inputs: ["package.json"], outputs: ["node_modules"] },
    }
    const runs = new Map<string, ProjectEnvironmentRun>()
    recordRunMock.mockImplementation(async (run: ProjectEnvironmentRun) => {
      runs.set(run.id, run)
    })
    listRunsMock.mockImplementation(async () => [...runs.values()].reverse())
    workspaceFiles = { "package.json": '{"name":"demo"}' }
    workspacePaths = new Set(["node_modules"])
    secretPreflightOverrides = { api_token: { status: "bound", revision: "rev-v1" } }

    const req = {
      environment: withSecret,
      executionRoot: "/repo-f21",
      scope: "local" as const,
      surface: "interactive" as const,
    }
    const first = await executeProjectEnvironment(req)
    expect(first.success).toBe(true)
    expect(first.reused).toBeUndefined()
    expect(callMock).toHaveBeenCalledTimes(1)

    // Same secret revision -> reuses setup without invoking Host execute again
    const second = await executeProjectEnvironment(req)
    expect(second.reused).toBe(true)
    expect(callMock).toHaveBeenCalledTimes(1)

    // Rotate secret on Host -> MUST re-run setup instead of reusing
    secretPreflightOverrides = { api_token: { status: "bound", revision: "rev-v2" } }
    const third = await executeProjectEnvironment(req)
    expect(third.reused).toBeUndefined()
    expect(third.success).toBe(true)
    expect(callMock).toHaveBeenCalledTimes(2)

    // Delete secret on Host -> MUST NOT reuse
    secretPreflightOverrides = { api_token: { status: "missing" } }
    const fourth = await executeProjectEnvironment(req)
    expect(fourth.reused).toBeUndefined()
    expect(callMock).toHaveBeenCalledTimes(3)
  })
})
