import { TEAM_FILE_INPUTS_MAX } from "@/lib/chat/team-file-inputs"
import type { TeamFileRunInput } from "@/types/team-files"

import { useChatStore } from "./chat-store"
import { composerTeamInputsOf, useComposerTeamInputsStore } from "./composer-team-inputs-store"

const input = (path: string, overrides: Partial<TeamFileRunInput> = {}): TeamFileRunInput => ({
  workspaceId: "ws_1",
  workspaceName: "Design",
  entryId: `tfe_${path}`,
  versionId: `tfv_${path}`,
  path,
  byteLength: 1,
  sha256: "a".repeat(64),
  mediaType: "text/plain",
  ...overrides,
})

beforeEach(() => {
  useComposerTeamInputsStore.setState({ inputs: {} })
  useChatStore.setState({ activeSessionId: null })
})

describe("composer team inputs", () => {
  it("stages per conversation, the new-chat composer under none", () => {
    const { add } = useComposerTeamInputsStore.getState()
    add("s1", [input("a")])
    add(null, [input("b")])
    expect(composerTeamInputsOf("s1").map((staged) => staged.path)).toEqual(["a"])
    expect(composerTeamInputsOf(null).map((staged) => staged.path)).toEqual(["b"])
    expect(composerTeamInputsOf("s2")).toEqual([])
  })

  it("reads an absent id as the focused conversation, as the chat store does", () => {
    useChatStore.setState({ activeSessionId: "focused" })
    useComposerTeamInputsStore.getState().add(undefined, [input("a")])
    expect(composerTeamInputsOf("focused").map((staged) => staged.path)).toEqual(["a"])
    expect(composerTeamInputsOf(null).map((staged) => staged.path)).toEqual(["a"])
  })

  it("takes a newer pick of the same file in place", () => {
    const { add } = useComposerTeamInputsStore.getState()
    add("s1", [input("a"), input("b")])
    add("s1", [input("a", { versionId: "tfv_new" })])
    expect(composerTeamInputsOf("s1").map((staged) => [staged.path, staged.versionId])).toEqual([
      ["a", "tfv_new"],
      ["b", "tfv_b"],
    ])
  })

  it("says how many did not fit", () => {
    const { add } = useComposerTeamInputsStore.getState()
    const many = Array.from({ length: TEAM_FILE_INPUTS_MAX + 2 }, (_, index) => input(`f${index}`))
    expect(add("s1", many)).toBe(2)
    expect(composerTeamInputsOf("s1")).toHaveLength(TEAM_FILE_INPUTS_MAX)
  })

  it("removes one file and clears a conversation", () => {
    const { add, remove, clear } = useComposerTeamInputsStore.getState()
    add("s1", [input("a"), input("b")])
    remove("s1", "ws_1", "a")
    expect(composerTeamInputsOf("s1").map((staged) => staged.path)).toEqual(["b"])
    remove("s1", "ws_1", "b")
    expect(useComposerTeamInputsStore.getState().inputs).toEqual({})
    add("s1", [input("c")])
    clear("s1")
    expect(composerTeamInputsOf("s1")).toEqual([])
    // Clearing what holds nothing leaves the state as it was.
    const before = useComposerTeamInputsStore.getState().inputs
    clear("s9")
    expect(useComposerTeamInputsStore.getState().inputs).toBe(before)
  })
})
