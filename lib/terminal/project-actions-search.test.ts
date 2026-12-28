import type { ChatSession } from "@cognia/agent-config-types"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import type { GlobalSearchContext, ParsedGlobalSearchQuery } from "@/lib/global-search/types"
import type { ProjectEnvironment } from "@cognia/plugin-contract/types/project-environment"

import { createProjectActionsProvider, paletteActionTarget } from "./project-actions-search"
import type { ProjectAction } from "./project-actions"

const env = {
  id: "env-1",
  name: "Node",
  actions: [
    { id: "dev", name: "Dev server", script: { default: "pnpm dev" } },
    { id: "test", name: "Run tests", script: { default: "pnpm test" } },
  ],
  keyringReferences: [],
  variables: {},
} as unknown as ProjectEnvironment
const actions: ProjectAction[] = env.actions.map((action) => ({ environment: env, action }))

const project = {
  id: "p1",
  roots: [{ id: "r", path: "/repo", isPrimary: true }],
} as unknown as Project
const worktreeChat = {
  id: "s1",
  projectId: "p1",
  executionContext: {
    location: "managedWorktree",
    projectId: "p1",
    projectRoot: "/repo",
    workspaceBinding: { kind: "managed", workspaceId: "w1" },
    execution: { roots: [{ role: "primary", aliasPath: "/wt/s1" }] },
  },
} as unknown as ChatSession

const ctx = (over: Partial<GlobalSearchContext> = {}) =>
  ({
    t: (key: string) => key,
    now: 0,
    activeProjectId: "p1",
    activeSessionId: null,
    sessions: [],
    workspaces: [project],
    ...over,
  }) as unknown as GlobalSearchContext

const query = (text: string) =>
  ({
    raw: text,
    text,
    needle: text.toLowerCase(),
    filters: {},
    tokens: [],
  }) as unknown as ParsedGlobalSearchQuery

describe("paletteActionTarget", () => {
  it("prefers the active conversation's working copy within the active workspace", () => {
    expect(
      paletteActionTarget(ctx({ activeSessionId: "s1", sessions: [worktreeChat] }))
    ).toMatchObject({
      cwd: "/wt/s1",
      sessionId: "s1",
    })
    expect(
      paletteActionTarget(
        ctx({ activeSessionId: "s1", sessions: [{ ...worktreeChat, projectId: "other" }] })
      )
    ).toEqual({ cwd: "/repo", scope: "local", projectId: "p1" })
    expect(paletteActionTarget(ctx({ activeProjectId: null }))).toBeNull()
  })

  it("does not run a conversation's action in the checkout when its worktree is elsewhere", () => {
    const elsewhere = {
      ...worktreeChat,
      executionContext: { ...worktreeChat.executionContext, execution: undefined },
    } as unknown as ChatSession
    expect(paletteActionTarget(ctx({ activeSessionId: "s1", sessions: [elsewhere] }))).toBeNull()
  })
})

describe("project actions provider", () => {
  it("finds the workspace's actions by name and runs the one picked", async () => {
    const run = jest.fn(async () => ({ kind: "terminal" as const }))
    const notify = jest.fn()
    const list = jest.fn(async () => actions)
    const provider = createProjectActionsProvider({
      list,
      current: async (action) => action,
      run,
      notify,
    })
    const result = await provider.search({
      query: query("tests"),
      ctx: ctx(),
      limit: 10,
      signal: new AbortController().signal,
    })
    expect(list).toHaveBeenCalledWith({ cwd: "/repo", scope: "local", projectId: "p1" })
    expect(result.items.map((item) => item.title)).toEqual(["Run tests"])
    const [item] = result.items
    expect(item).toMatchObject({
      kind: "action",
      subtitle: "Node",
      meta: "terminal.projectActions.meta",
    })
    if (item?.action.type !== "callback") throw new Error("expected a callback")
    await item.action.run()
    expect(run).toHaveBeenCalledWith(
      actions[1],
      { cwd: "/repo", scope: "local", projectId: "p1" },
      expect.any(AbortSignal),
      expect.any(Function)
    )
  })

  it("offers nothing without an active workspace", async () => {
    const list = jest.fn(async () => actions)
    const provider = createProjectActionsProvider({ list })
    const result = await provider.search({
      query: query("dev"),
      ctx: ctx({ activeProjectId: null }),
      limit: 10,
      signal: new AbortController().signal,
    })
    expect(result.items).toEqual([])
    expect(list).not.toHaveBeenCalled()
  })
})
