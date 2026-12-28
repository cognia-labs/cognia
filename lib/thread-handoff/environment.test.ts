/** @jest-environment jsdom */
import "fake-indexeddb/auto"

import { __resetDbForTesting, getDb } from "@/lib/db/schema"
import type { ChatSession } from "@cognia/agent-config-types"
import type {
  EnvironmentChoice,
  ProjectEnvironment,
} from "@cognia/plugin-contract/types/project-environment"

import { carriedEnvironment, settleHandoffEnvironment } from "./environment"

const environment = (id: string, overrides: Partial<ProjectEnvironment> = {}) => ({
  id,
  projectId: "app",
  name: id.toUpperCase(),
  isEnabled: true,
  setupScript: { default: "pnpm install" },
  actions: [],
  variables: { MODE: "dev" },
  keyringReferences: [],
  revision: 3,
  createdAt: 1,
  updatedAt: 1,
  ...overrides,
})

const chat = (choice?: EnvironmentChoice) =>
  ({
    projectId: "app",
    executionContext: {
      location: "local",
      projectId: "app",
      projectRoot: "/repo",
      ...(choice ? { environment: choice } : {}),
    },
  }) as Pick<ChatSession, "projectId" | "executionContext">

const uses = (environmentId: string): EnvironmentChoice => ({ kind: "environment", environmentId })

/** The target's workspace, or null when it has none. */
let target: { id: string; default?: string; environments: ProjectEnvironment[] } | null
const call = jest.fn(async (name: string, _args?: unknown): Promise<unknown> => {
  if (name === "project_environment_list") {
    return {
      project: target && { id: target.id, name: "App" },
      defaultEnvironmentId: target?.default ?? null,
      environments: target?.environments ?? [],
    }
  }
  if (name === "host_admin_lease_issue") return { token: "approved" }
  return { ok: true }
})
const close = jest.fn()
const settle = (
  session: Parameters<typeof settleHandoffEnvironment>[0],
  options: Partial<Parameters<typeof settleHandoffEnvironment>[2]> = {}
) =>
  settleHandoffEnvironment(session, "host-1", { travels: false, ...options }, async () => ({
    transport: { call } as never,
    close,
  }))

beforeEach(async () => {
  __resetDbForTesting()
  jest.clearAllMocks()
  const db = getDb()
  await Promise.all([db.projects.clear(), db.projectEnvironments.clear()])
  await db.projects.put({
    id: "app",
    name: "App",
    roots: [{ id: "r1", path: "/repo", isPrimary: true }],
    defaultEnvironmentId: "mine",
  } as never)
  await db.projectEnvironments.bulkPut([
    environment("mine"),
    environment("other"),
    environment("off", { isEnabled: false }),
  ])
  target = { id: "app", default: "mine", environments: [environment("mine"), environment("other")] }
})

afterEach(() => expect(close).toHaveBeenCalledTimes(call.mock.calls.length > 0 ? 1 : 0))

describe("what a conversation takes along", () => {
  it("is its own choice, or no environment when it works outside the workspace", () => {
    expect(carriedEnvironment(chat())).toBeUndefined()
    expect(carriedEnvironment(chat(uses("mine")))).toEqual(uses("mine"))
    expect(carriedEnvironment({})).toEqual({ kind: "none" })
    expect(
      carriedEnvironment({
        executionContext: {
          ...chat(uses("mine")).executionContext!,
          workspaceBinding: { kind: "managed", workspaceId: "w" },
        },
      })
    ).toEqual({ kind: "none" })
  })
})

describe("settled without asking", () => {
  it.each<[string, EnvironmentChoice | undefined, () => void, EnvironmentChoice | undefined]>([
    ["the same default on both sides stays the default", undefined, () => {}, undefined],
    ["an environment the target has too", uses("other"), () => {}, uses("other")],
    [
      "a default that differs there is named, so the work stays the same",
      undefined,
      () => (target!.default = "other"),
      uses("mine"),
    ],
    ["no environment stays none", { kind: "none" }, () => {}, { kind: "none" }],
  ])("%s", async (_case, choice, arrange, expected) => {
    arrange()
    await expect(settle(chat(choice))).resolves.toEqual({
      kind: "settled",
      workspace: {
        projectId: "app",
        ...(expected ? { environment: expected } : { environment: undefined }),
      },
    })
  })

  it("does not pick up the target's default when the workspace has none here", async () => {
    await getDb().projects.update("app", { defaultEnvironmentId: undefined })
    await expect(settle(chat())).resolves.toMatchObject({
      workspace: { environment: { kind: "none" } },
    })
  })

  it("goes on in the target's own workspace for the folder", async () => {
    target!.id = "theirs"
    await expect(settle(chat())).resolves.toMatchObject({ workspace: { projectId: "theirs" } })
  })

  it("knows what a workspace that travels brings", async () => {
    target = null
    await expect(settle(chat(uses("other")), { travels: true })).resolves.toEqual({
      kind: "settled",
      workspace: { environment: uses("other") },
    })
  })

  it("leaves a workspace the target lacks to the target's own check", async () => {
    target = null
    await expect(settle(chat(uses("off")))).resolves.toEqual({
      kind: "settled",
      workspace: { environment: uses("off") },
    })
  })
})

describe("a question for the person", () => {
  it("offers what the target has, and a copy of one it lacks", async () => {
    target = {
      id: "theirs",
      environments: [environment("x"), environment("y", { isEnabled: false })],
    }
    await expect(settle(chat())).resolves.toMatchObject({
      kind: "ask",
      problem: "missing",
      name: "MINE",
      projectId: "theirs",
      offered: [{ id: "x" }],
      copy: { id: "mine" },
    })
  })

  it("does not go around an owner who switched it off", async () => {
    target!.environments[0] = environment("mine", { isEnabled: false })
    await expect(settle(chat())).resolves.toMatchObject({
      kind: "ask",
      problem: "disabled",
      offered: [{ id: "other" }],
      copy: null,
    })
  })

  it.each(["off", "deleted-long-ago"])(
    "asks about one that cannot be used here either (%s)",
    async (id) => {
      await expect(settle(chat(uses(id)))).resolves.toMatchObject({
        kind: "ask",
        problem: "gone",
        copy: null,
      })
      expect(call).toHaveBeenCalledTimes(1)
    }
  )
})

describe("an answer", () => {
  beforeEach(() => {
    target = { id: "theirs", environments: [environment("x")] }
  })

  it.each<EnvironmentChoice>([{ kind: "none" }, uses("x")])(
    "is what goes along: %j",
    async (answer) => {
      await expect(settle(chat(), { answer: answer as never })).resolves.toEqual({
        kind: "settled",
        workspace: { projectId: "theirs", environment: answer },
      })
    }
  )

  it("writes a copy into the target's workspace, approved as it is sent", async () => {
    await expect(settle(chat(), { answer: { kind: "copy" } })).resolves.toEqual({
      kind: "settled",
      workspace: { projectId: "theirs", environment: uses("mine") },
    })
    const change = {
      environment: expect.objectContaining({
        id: "mine",
        projectId: "theirs",
        variables: { MODE: "dev" },
      }),
      baseRevision: null,
    }
    expect(call).toHaveBeenCalledWith(
      "host_admin_lease_issue",
      expect.objectContaining({ operations: ["project_environment_save"], change })
    )
    expect(call).toHaveBeenLastCalledWith("project_environment_save", {
      ...change,
      adminLease: "approved",
    })
    const [, sent] = call.mock.calls.at(-1)! as [string, { environment: object }]
    expect(sent.environment).not.toHaveProperty("revision")
  })

  it("is a question again when it no longer fits", async () => {
    await expect(settle(chat(), { answer: uses("gone-since") as never })).resolves.toMatchObject({
      kind: "ask",
    })
    target!.environments.push(environment("mine", { isEnabled: false }))
    await expect(
      settleHandoffEnvironment(
        chat(),
        "h",
        { travels: false, answer: { kind: "copy" } },
        async () => ({
          transport: { call } as never,
          close: () => {},
        })
      )
    ).resolves.toMatchObject({ kind: "ask", problem: "disabled" })
    expect(call.mock.calls.map(([name]) => name)).not.toContain("project_environment_save")
  })
})
