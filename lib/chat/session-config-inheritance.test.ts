import type { ChatSession } from "@cognia/agent-config-types"
import {
  inheritableComposition,
  inheritableSessionConfig,
  missingInheritedSessionConfig,
} from "./session-config-inheritance"

const parent: ChatSession = {
  id: "main",
  title: "Main",
  createdAt: 1,
  updatedAt: 1,
  model: "claude",
  providerOverride: "anthropic",
  accountId: "account",
  characterId: "character",
  teamId: "team",
  squadId: "squad",
  externalAgentModels: { codex: { kind: "native", modelId: "model" } },
  sandboxEnabled: true,
  sandboxTier: "microvm",
  sandboxTierFollowsDefault: false,
  computerUseTarget: "local",
  workingDir: "/work",
  hostBinding: { origin: { kind: "remote", hostId: "host-a" }, workspaceRoot: "/work" },
  permissionMode: "acceptEdits",
  systemPrompt: "Instructions",
  activePresetId: "preset",
  disabledSkillIds: ["skill"],
  toolFilter: { mode: "allow", tools: ["Read"] },
  maxThinkingTokens: 1000,
  outputStyle: "custom",
  customOutputStyle: "Concise",
  bareMode: false,
  debugMode: true,
  briefMode: true,
  messageDisplayOverride: { preset: "inspector" },
  engineSession: { engine: "claude-agent-sdk", nativeId: "sdk" },
  runtimeRef: { kind: "builtin", engine: "ai-sdk" },
  composition: { presetId: "minimal", authority: "plan" },
  branchSeed: { kind: "transcript", content: "History" },
} as ChatSession

it("inherits all branch configuration while leaving thread state and identity behind", () => {
  const config = inheritableSessionConfig(parent)
  const expected: Partial<ChatSession> = { ...parent }
  for (const key of [
    "id",
    "title",
    "createdAt",
    "updatedAt",
    "engineSession",
    "branchSeed",
  ] as const) {
    delete expected[key]
  }
  expect(config).toEqual(expected)
  expect(config).not.toHaveProperty("engineSession")
  expect(config).not.toHaveProperty("branchSeed")
  // The engine and the mode carry over (ADR-0268 §9).
  expect(config.runtimeRef).toEqual({ kind: "builtin", engine: "ai-sdk" })
  expect(config.composition).toEqual({ presetId: "minimal", authority: "plan" })
})

it("keeps the limit to one window of the desktop", () => {
  const window = { processId: 1, windowId: 2, appName: "Notes", title: "" }
  const limited = (desktopWindow: typeof window | null) =>
    ({ ...parent, desktopWindow }) as ChatSession
  expect(inheritableSessionConfig(limited(window))).toMatchObject({ desktopWindow: window })
  expect(inheritableSessionConfig(limited(null))).toMatchObject({ desktopWindow: null })
  // A side question works beside the one that has the window.
  expect(inheritableSessionConfig(limited(window), "aside")).toMatchObject({ desktopWindow: null })
  expect(
    missingInheritedSessionConfig({ id: "aside" } as ChatSession, limited(window))
  ).toMatchObject({ desktopWindow: null })
  expect(inheritableSessionConfig(parent)).not.toHaveProperty("desktopWindow")
})

it("never carries the parent's verified native resume into a new conversation", () => {
  const verified = {
    ...parent,
    runtimeRef: { kind: "external", agentId: "claude-code" },
    composition: {
      presetId: "standard",
      verifiedNativeResume: true,
      verifiedNativeResumeAgentId: "claude-code",
    },
  } as ChatSession
  expect(inheritableSessionConfig(verified).composition).toEqual({ presetId: "standard" })
  expect(inheritableSessionConfig(verified, "aside").composition).toEqual({
    presetId: "standard",
  })
  expect(inheritableComposition(undefined)).toBeUndefined()
})

it("asides inherit the same configuration without launching a team or squad", () => {
  const config = inheritableSessionConfig(parent, "aside")
  const branch = inheritableSessionConfig(parent)
  delete branch.teamId
  delete branch.squadId
  expect(config).toEqual(branch)
  expect(config).not.toHaveProperty("teamId")
  expect(config).not.toHaveProperty("squadId")
  expect(config.characterId).toBe("character")
})

it("only fills undefined aside fields, preserving false values and empty choices", () => {
  const existing = {
    ...parent,
    model: "chosen",
    sandboxEnabled: false,
    disabledSkillIds: [],
    systemPrompt: "",
    accountId: undefined,
  } as ChatSession
  expect(missingInheritedSessionConfig(existing, parent)).toEqual({ accountId: "account" })
  expect(missingInheritedSessionConfig(existing, { ...parent, accountId: undefined })).toEqual({})
})

describe("a conversation in an SSH workspace", () => {
  const binding = { kind: "ssh" as const, profileId: "ssh-1", remoteRoot: "/srv/app" }
  const remoteParent: ChatSession = {
    ...parent,
    executionContext: {
      location: "local",
      workspaceBinding: binding,
      projectId: "",
      projectRoot: "",
      taskWorkspace: { taskId: "task-workspace:main", workspaceKey: "ssh:ssh-1:/srv/app" },
    },
  }

  it("binds every branch and side question to the same folder, with a task of its own", () => {
    for (const purpose of ["branch", "aside"] as const) {
      const context = inheritableSessionConfig(remoteParent, purpose).executionContext
      expect(context).toMatchObject({
        location: "local",
        workspaceBinding: binding,
        projectId: "",
        projectRoot: "",
        taskWorkspace: { workspaceKey: "ssh:ssh-1:/srv/app" },
      })
      expect(context?.taskWorkspace.taskId).not.toBe("task-workspace:main")
    }
  })

  it("binds a legacy side question that predates the binding, and keeps a bound one", () => {
    const legacy = { id: "aside", title: "Aside", createdAt: 1, updatedAt: 1 } as ChatSession
    expect(missingInheritedSessionConfig(legacy, remoteParent).executionContext).toMatchObject({
      workspaceBinding: binding,
    })
    expect(
      missingInheritedSessionConfig(
        { ...legacy, executionContext: remoteParent.executionContext },
        remoteParent
      )
    ).not.toHaveProperty("executionContext")
  })

  it("hands a local conversation's children no execution context", () => {
    expect(inheritableSessionConfig(parent, "branch")).not.toHaveProperty("executionContext")
    expect(inheritableSessionConfig(parent, "aside")).not.toHaveProperty("executionContext")
  })
})
