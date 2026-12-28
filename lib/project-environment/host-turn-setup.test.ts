/** @jest-environment jsdom */
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"

import { executeProjectEnvironment } from "./executor"
import { setUpHostTurnEnvironment } from "./host-turn-setup"
import { resolveEnvironmentForRun } from "./resolve-environment"

jest.mock("./executor", () => ({
  executeProjectEnvironment: jest.fn(async () => ({ success: true, bypassed: false })),
}))
jest.mock("./resolve-environment", () => ({
  resolveEnvironmentForRun: jest.fn(async ({ environment }: { environment: unknown }) => ({
    environment,
  })),
}))

const execute = jest.mocked(executeProjectEnvironment)
const resolve = jest.mocked(resolveEnvironmentForRun)

const environment = {
  id: "env-host",
  projectId: "project-1",
  name: "Host",
  isEnabled: true,
  setupScript: { default: "pnpm install" },
  actions: [],
  variables: {},
  keyringReferences: [],
  createdAt: 1,
  updatedAt: 1,
}
const session = (environmentId?: string, choice?: { kind: "none" | "default" }) =>
  ({
    id: "session-1",
    executionContext: {
      location: "managedWorktree",
      projectId: "project-1",
      projectRoot: "/repo",
      ...(environmentId ? { environment: { kind: "environment", environmentId } } : {}),
      ...(choice ? { environment: choice } : {}),
    },
  }) as never

const fixture = createDbTestFixture({ seeded: false })
beforeAll(fixture.initialize)
afterAll(fixture.dispose)
beforeEach(async () => {
  await fixture.restore()
  execute.mockClear()
  resolve.mockClear()
  await getDb().projectEnvironments.put(environment as never)
})

it("runs the setup in the turn's folder, under the turn's run, and can be stopped", async () => {
  const { signal } = new AbortController()
  await expect(
    setUpHostTurnEnvironment({
      session: session("env-host"),
      executionRoot: "/worktrees/session-1",
      executionRunId: "run-1",
      owner: true,
      signal,
    })
  ).resolves.toEqual({ ok: true })
  expect(resolve).toHaveBeenCalledWith(
    expect.objectContaining({ executionRoot: "/worktrees/session-1", projectId: "project-1" })
  )
  expect(execute).toHaveBeenCalledWith({
    environment,
    credentialContext: { sessionId: "session-1", executionRunId: "run-1" },
    executionRoot: "/worktrees/session-1",
    scope: "managedWorktree",
    surface: "interactive",
    signal,
  })
})

it("goes by the conversation's own marks when the Host tracks no run", async () => {
  const run = () => setUpHostTurnEnvironment({ session: session("env-host"), owner: true })
  await getDb().sessions.put({ id: "session-1", title: "S", createdAt: 1, updatedAt: 1 } as never)
  await run()
  expect(execute).toHaveBeenLastCalledWith(
    expect.objectContaining({
      credentialContext: { sessionId: "session-1" },
      executionRoot: "/repo",
    })
  )
  // A conversation whose marks cannot be read stays closed.
  await getDb().sessions.delete("session-1")
  await run()
  expect(execute).toHaveBeenLastCalledWith(
    expect.objectContaining({
      credentialContext: { sessionId: "session-1", personalEgressBlocked: true },
    })
  )
})

it("says why a setup failed, whether it ended or threw", async () => {
  execute.mockResolvedValueOnce({ success: false, bypassed: false, error: "exited with code 1" })
  const run = () => setUpHostTurnEnvironment({ session: session("env-host"), owner: true })
  await expect(run()).resolves.toEqual({
    ok: false,
    code: "environment_setup_failed",
    message: "exited with code 1",
  })
  execute.mockRejectedValueOnce(new Error("no shell"))
  await expect(run()).resolves.toEqual({
    ok: false,
    code: "environment_setup_failed",
    message: "no shell",
  })
})

it("refuses an environment that is disabled, or that this Host does not hold for the project", async () => {
  await getDb().projectEnvironments.put({
    ...environment,
    id: "env-other",
    projectId: "project-2",
  } as never)
  for (const id of ["env-gone", "env-other"]) {
    await expect(
      setUpHostTurnEnvironment({ session: session(id), owner: true })
    ).resolves.toMatchObject({ ok: false, code: "environment_unavailable" })
  }
  await getDb().projectEnvironments.put({ ...environment, isEnabled: false } as never)
  await expect(
    setUpHostTurnEnvironment({ session: session("env-host"), owner: true })
  ).resolves.toMatchObject({
    code: "environment_unavailable",
    message: expect.stringContaining('"Host" is disabled'),
  })
  expect(execute).not.toHaveBeenCalled()
})

it("follows the workspace's default, unless the chat chose none", async () => {
  const run = (choice?: { kind: "none" | "default" }) =>
    setUpHostTurnEnvironment({ session: session(undefined, choice), owner: true })
  await expect(run()).resolves.toEqual({ ok: true })
  expect(execute).not.toHaveBeenCalled()

  await getDb().projects.put({
    id: "project-1",
    name: "Project",
    defaultEnvironmentId: "env-host",
  } as never)
  await expect(run({ kind: "none" })).resolves.toEqual({ ok: true })
  expect(execute).not.toHaveBeenCalled()
  for (const choice of [undefined, { kind: "default" }] as const) {
    execute.mockClear()
    await expect(run(choice)).resolves.toEqual({ ok: true })
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ environment }))
  }
})

it("never runs the owner's setup for a member", async () => {
  const run = () => setUpHostTurnEnvironment({ session: session("env-host"), owner: false })
  await expect(run()).resolves.toMatchObject({ ok: false, code: "environment_setup_owner_only" })
  for (const change of [
    { setupScript: { default: "", byOs: { macos: "brew bundle" } } },
    { setupScript: { default: "" }, bootstrapAgent: { enabled: true } },
  ]) {
    await getDb().projectEnvironments.put({ ...environment, ...change } as never)
    await expect(run()).resolves.toMatchObject({ code: "environment_setup_owner_only" })
  }
  // Nothing to run: the member's turn needs no setup.
  await getDb().projectEnvironments.put({ ...environment, setupScript: { default: " " } } as never)
  await expect(run()).resolves.toEqual({ ok: true })
  expect(execute).not.toHaveBeenCalled()
})
