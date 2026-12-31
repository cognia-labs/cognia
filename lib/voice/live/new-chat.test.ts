import { resetNewChatDraft, useNewChatDraftStore } from "@/stores/chat/new-chat-draft-store"
import { useNewChatExecutionStore } from "@/stores/chat/new-chat-execution-store"
import { useChatStore } from "@/stores/chat"
import { useProjectStore } from "@/stores/project/project-store"
import { useUIStore } from "@/stores/ui"
import { assertPickedBranchIsOut, readNewCallChat, startCallChat } from "./new-chat"

const mockStart = jest.fn(async (_input: unknown) => ({ id: "made" }))
jest.mock("@/lib/chat/start-session", () => ({
  startNewSession: (input: unknown) => mockStart(input),
}))
const mockCharacter = jest.fn(async (id: string): Promise<unknown> => ({ id }))
jest.mock("@/lib/db/characters", () => ({
  resolveCharacterById: (id: string) => mockCharacter(id),
}))
const mockBranches = jest.fn(async (_path: string): Promise<unknown> => [])
jest.mock("@/lib/git/commands", () => ({ gitBranches: (path: string) => mockBranches(path) }))

const scope = { assertActive: () => undefined } as never
const picked = {
  location: "local" as const,
  base: { kind: "workingState" as const },
  rootId: "docs",
  checkoutBranch: "docs-only",
}

beforeEach(() => {
  jest.clearAllMocks()
  resetNewChatDraft()
  useNewChatExecutionStore.setState({ pick: null })
  useChatStore.setState({ activeSessionId: null, permissionMode: null as never })
  useUIStore.setState({ selectedGuild: { kind: "dm" } })
  useProjectStore.setState({
    loaded: true,
    activeProjectId: "p1",
    projects: [
      {
        id: "p1",
        name: "App",
        defaultCharacterId: "reviewer",
        roots: [
          { id: "app", path: "/app", isPrimary: true },
          { id: "docs", path: "/docs", isPrimary: false },
        ],
      },
      { id: "p2", name: "Other", roots: [] },
    ] as never,
  })
})

describe("what the welcome is set to", () => {
  it("is read when the call is asked for", async () => {
    useNewChatDraftStore.getState().setNewChatDraft({ model: "gemini-4-pro" })
    useChatStore.setState({ permissionMode: "plan" })
    useNewChatExecutionStore.setState({ pick: { projectId: "p1", value: picked } })
    const asked = readNewCallChat()
    // The person goes on to another workspace while the call connects.
    useProjectStore.setState({ activeProjectId: "p2" })
    await expect(asked).resolves.toEqual({
      projectId: "p1",
      execution: picked,
      draft: { model: "gemini-4-pro", permissionMode: "plan" },
    })
  })

  it("names the group chat whose welcome is open", async () => {
    useUIStore.setState({ selectedGuild: { kind: "team", teamId: "team-1" } })
    await expect(readNewCallChat()).resolves.toMatchObject({ teamId: "team-1" })
  })
})

describe("the chat the call gets", () => {
  it("is made as the first message would, without coming to the front", async () => {
    const draft = { model: "gemini-4-pro", permissionMode: "plan" as const }
    await expect(
      startCallChat({ projectId: "p1", execution: picked, draft }, { title: "Tidy up", scope })
    ).resolves.toEqual({ id: "made" })
    expect(mockStart).toHaveBeenCalledWith({
      title: "Tidy up",
      projectId: "p1",
      // The workspace's agent, as in any chat a person starts there.
      characterId: "reviewer",
      executionLocation: "local",
      executionBase: { kind: "workingState" },
      environment: undefined,
      rootId: "docs",
      worktreeName: undefined,
      draft,
      scope,
      activate: false,
      rememberChoice: false,
    })
  })

  it("keeps the agent that was picked", async () => {
    await startCallChat({ projectId: "p1", draft: { characterId: "writer" } }, { scope })
    expect(mockStart).toHaveBeenCalledWith(
      expect.not.objectContaining({ characterId: expect.anything() })
    )
    expect(mockStart).toHaveBeenCalledWith(
      expect.objectContaining({ draft: { characterId: "writer" } })
    )
  })

  it("belongs to the group chat, which has agents of its own", async () => {
    await startCallChat({ projectId: "p1", teamId: "team-1", draft: {} }, { scope })
    const [input] = mockStart.mock.calls[0]
    expect(input).toMatchObject({ kind: "team", teamId: "team-1" })
    expect(input).not.toHaveProperty("characterId")
  })

  it("names no workspace that is gone by then", async () => {
    await startCallChat({ projectId: "deleted", execution: picked, draft: {} }, { scope })
    const [input] = mockStart.mock.calls[0]
    expect(input).not.toHaveProperty("projectId")
    expect(input).not.toHaveProperty("rootId")
  })
})

describe("a branch that was picked but is not out", () => {
  it("stops the hand-over", async () => {
    mockBranches.mockResolvedValue([
      { name: "main", isCurrent: true },
      { name: "docs-only", isCurrent: false },
    ])
    await expect(
      assertPickedBranchIsOut({ projectId: "p1", execution: picked })
    ).rejects.toMatchObject({
      reason: "branch-waiting",
      message: expect.stringContaining("docs-only"),
    })
    expect(mockBranches).toHaveBeenCalledWith("/docs")
  })

  it("is no matter once the folder is on it", async () => {
    mockBranches.mockResolvedValue([{ name: "docs-only", isCurrent: true }])
    await expect(
      assertPickedBranchIsOut({ projectId: "p1", execution: picked })
    ).resolves.toBeUndefined()
  })

  it("starts nothing when git cannot say", async () => {
    mockBranches.mockRejectedValue(new Error("not a repository"))
    await expect(
      assertPickedBranchIsOut({ projectId: "p1", execution: picked })
    ).rejects.toMatchObject({ reason: "folder-unreadable" })
  })

  it.each([
    ["nothing was picked", { projectId: "p1" }],
    [
      "the chat gets a worktree",
      { projectId: "p1", execution: { ...picked, location: "managedWorktree" as const } },
    ],
  ])("asks git nothing when %s", async (_name, chat) => {
    await expect(assertPickedBranchIsOut(chat)).resolves.toBeUndefined()
    expect(mockBranches).not.toHaveBeenCalled()
  })
})
