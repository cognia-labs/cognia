import type { ChatSession } from "@cognia/agent-config-types"
import type {
  GlobalSearchContext,
  GlobalSearchItem,
  ParsedGlobalSearchQuery,
} from "@/lib/global-search/types"

import type { SshHostProfile } from "./ssh-profiles"
import { createSshWorkspaceExecutionContext } from "./ssh-workspace-binding"
import {
  SSH_WORKSPACE_OPEN_PROVIDER_ID,
  SSH_WORKSPACE_RECENTS_PROVIDER_ID,
  createSshWorkspaceOpenProvider,
  createSshWorkspaceRecentsProvider,
  type SshWorkspaceSearchDeps,
} from "./ssh-workspace-search"

const HOSTS: SshHostProfile[] = [
  {
    id: "ssh-1",
    name: "Build box",
    host: "build.example",
    port: 22,
    username: "deploy",
    authMethod: "agent",
  },
  {
    id: "ssh-2",
    name: "Lab",
    host: "lab.example",
    port: 2200,
    username: "ops",
    authMethod: "agent",
  },
  // Dialed from another Host: never offered.
  {
    id: "ssh-r",
    name: "Behind",
    host: "inner.example",
    port: 22,
    username: "ops",
    authMethod: "agent",
    hostScope: "host-2",
  },
] as SshHostProfile[]

function chat(id: string, profileId: string, remoteRoot: string, updatedAt: number) {
  return {
    id,
    updatedAt,
    createdAt: 1,
    executionContext: createSshWorkspaceExecutionContext(
      { kind: "ssh", profileId, remoteRoot },
      id
    ),
  } as unknown as ChatSession
}

const SESSIONS = [
  chat("a", "ssh-1", "/srv/app", 10),
  chat("b", "ssh-1", "/srv/app", 30),
  chat("c", "ssh-9", "/data", 20),
  { id: "local", updatedAt: 99, createdAt: 1 } as unknown as ChatSession,
]

const ctx = (over: Partial<GlobalSearchContext> = {}) =>
  ({
    t: (key: string, values?: Record<string, unknown>) =>
      values ? `${key}:${JSON.stringify(values)}` : key,
    now: 100,
    isTauri: true,
    sessions: SESSIONS,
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

function deps(
  patch: Partial<SshWorkspaceSearchDeps> = {}
): SshWorkspaceSearchDeps & { open: jest.Mock } {
  return { profiles: () => HOSTS, open: jest.fn(), unavailable: () => null, ...patch } as never
}

const signal = new AbortController().signal

async function run(item: GlobalSearchItem) {
  if (item.action.type !== "callback") throw new Error("expected a callback action")
  await item.action.run()
}

describe("recent SSH workspaces in the palette", () => {
  it("suggests one row per folder, newest first, and reopens it through the open flow", async () => {
    const d = deps()
    const provider = createSshWorkspaceRecentsProvider(d)
    expect(provider).toMatchObject({ id: SSH_WORKSPACE_RECENTS_PROVIDER_ID, kind: "workspace" })
    const items = await provider.suggest!({ ctx: ctx(), limit: 10, signal })
    expect(items.map((item) => item.title)).toEqual(["Build box:/srv/app", "?:/data"])
    expect(items[0]).toMatchObject({ title: "Build box:/srv/app", timestamp: 30 })
    expect(items[0].extra).toBeUndefined()
    await run(items[0])
    expect(d.open).toHaveBeenCalledWith({ profileId: "ssh-1", remoteRoot: "/srv/app" })
  })

  it("draws a folder whose saved host is gone disabled, with the reason", async () => {
    const items = await createSshWorkspaceRecentsProvider(deps()).suggest!({
      ctx: ctx(),
      limit: 10,
      signal,
    })
    const gone = items.find((item) => item.title === "?:/data")
    expect(gone?.extra).toEqual({ disabledReason: "terminal.sshWorkspace.palette.hostMissing" })
  })

  it("finds a folder by host name or path", async () => {
    const provider = createSshWorkspaceRecentsProvider(deps())
    const result = await provider.search({ query: query("build"), ctx: ctx(), limit: 10, signal })
    expect(result.items.map((item) => item.title)).toEqual(["Build box:/srv/app"])
  })

  it("draws every row disabled off the desktop and while another Host is driven", async () => {
    for (const [reason, key] of [
      ["not-desktop", "terminal.sshWorkspace.unavailable.notDesktop"],
      ["remote-host", "terminal.sshWorkspace.unavailable.remoteHost"],
    ] as const) {
      const items = await createSshWorkspaceRecentsProvider(deps({ unavailable: () => reason }))
        .suggest!({ ctx: ctx(), limit: 10, signal })
      expect(items.every((item) => item.extra?.disabledReason === key)).toBe(true)
    }
  })
})

describe('"Open SSH workspace…" in the palette', () => {
  it("offers each saved host this desktop dials, and asks the open flow for its folder", async () => {
    const d = deps()
    const provider = createSshWorkspaceOpenProvider(d)
    expect(provider).toMatchObject({ id: SSH_WORKSPACE_OPEN_PROVIDER_ID, kind: "action" })
    const result = await provider.search({ query: query("ssh"), ctx: ctx(), limit: 10, signal })
    expect(result.items.map((item) => item.id)).toEqual(
      expect.arrayContaining(["ssh-workspace-open:ssh-1", "ssh-workspace-open:ssh-2"])
    )
    expect(result.items.map((item) => item.id)).not.toContain("ssh-workspace-open:ssh-r")
    const lab = result.items.find((item) => item.id === "ssh-workspace-open:ssh-2")!
    expect(lab.subtitle).toBe("ops@lab.example:2200")
    expect(lab.title).toBe('terminal.sshWorkspace.palette.openOn:{"name":"Lab"}')
    await run(lab)
    expect(d.open).toHaveBeenCalledWith({ profileId: "ssh-2" })
  })

  it("is disabled with the reason off the desktop", async () => {
    const result = await createSshWorkspaceOpenProvider(
      deps({ unavailable: () => "not-desktop" })
    ).search({ query: query("ssh"), ctx: ctx(), limit: 10, signal })
    expect(result.items.length).toBeGreaterThan(0)
    expect(
      result.items.every(
        (item) => item.extra?.disabledReason === "terminal.sshWorkspace.unavailable.notDesktop"
      )
    ).toBe(true)
  })
})
