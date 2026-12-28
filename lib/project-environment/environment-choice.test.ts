import type { SessionExecutionContext } from "@cognia/plugin-contract/types/execution-context"
import type { ProjectEnvironment } from "@cognia/plugin-contract/types/project-environment"

import {
  chooseEnvironment,
  environmentChoiceKey,
  environmentChoiceOf,
  EnvironmentUnavailableError,
  environmentWorkspaceOf,
  usableEnvironment,
} from "./environment-choice"

const row = (id: string, isEnabled = true) =>
  ({ id, name: `Name of ${id}`, isEnabled }) as ProjectEnvironment

const workspace = {
  defaultEnvironmentId: "usual",
  environments: [row("usual"), row("other"), row("off", false)],
}

describe("the environment a choice stands for", () => {
  it("is the workspace's default until something is chosen", () => {
    const usual = { kind: "environment", environment: workspace.environments[0] }
    expect(chooseEnvironment(workspace, undefined)).toEqual(usual)
    expect(chooseEnvironment(workspace, { kind: "default" })).toEqual(usual)
    expect(chooseEnvironment({ ...workspace, defaultEnvironmentId: null }, undefined)).toEqual({
      kind: "none",
    })
  })

  it("is the chosen one, or none when that was chosen", () => {
    expect(
      chooseEnvironment(workspace, { kind: "environment", environmentId: "other" })
    ).toMatchObject({ kind: "environment", environment: { id: "other" } })
    expect(chooseEnvironment(workspace, { kind: "none" })).toEqual({ kind: "none" })
  })

  it("is never replaced when it is gone or disabled", () => {
    expect(chooseEnvironment(workspace, { kind: "environment", environmentId: "gone" })).toEqual({
      kind: "unavailable",
      environmentId: "gone",
      reason: "missing",
    })
    const disabled = {
      kind: "unavailable",
      environmentId: "off",
      reason: "disabled",
      name: "Name of off",
    }
    expect(chooseEnvironment(workspace, { kind: "environment", environmentId: "off" })).toEqual(
      disabled
    )
    expect(chooseEnvironment({ ...workspace, defaultEnvironmentId: "off" }, undefined)).toEqual(
      disabled
    )
  })
})

describe("using it", () => {
  it("gives the environment or nothing", () => {
    expect(usableEnvironment({ kind: "none" })).toBeUndefined()
    expect(usableEnvironment({ kind: "environment", environment: row("usual") })?.id).toBe("usual")
  })

  it.each([
    [{ reason: "disabled", name: "Tools" }, '"Tools" is disabled'],
    [{ reason: "disabled" }, '"env" is disabled'],
    [{ reason: "missing" }, "no longer exists"],
  ] as const)("stops the work when it cannot be used: %j", (why, message) => {
    const choice = { kind: "unavailable", environmentId: "env", ...why } as const
    let thrown: unknown
    try {
      usableEnvironment(choice)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(EnvironmentUnavailableError)
    expect(thrown).toMatchObject({ code: "environment_unavailable", choice })
    expect((thrown as Error).message).toContain(message)
  })
})

it("looks for environments only where the checkout is the workspace's own", () => {
  const context = (kind?: string) =>
    ({
      projectId: "project",
      ...(kind ? { workspaceBinding: { kind } } : {}),
    }) as SessionExecutionContext
  expect(environmentWorkspaceOf(context())).toBe("project")
  expect(environmentWorkspaceOf(context("root"))).toBe("project")
  expect(environmentWorkspaceOf(context("managed"))).toBeUndefined()
  expect(environmentWorkspaceOf(context("ssh"))).toBeUndefined()
  expect(environmentWorkspaceOf(undefined)).toBeUndefined()
})

it("has one key per choice, also for an environment named like another choice", () => {
  const choices = [
    { kind: "default" },
    { kind: "none" },
    { kind: "environment", environmentId: "none" },
    { kind: "environment", environmentId: "id:x" },
  ] as const
  expect(new Set(choices.map(environmentChoiceKey)).size).toBe(choices.length)
  for (const choice of choices) {
    expect(environmentChoiceOf(environmentChoiceKey(choice))).toEqual(choice)
  }
  expect(environmentChoiceKey(undefined)).toBe("default")
})
