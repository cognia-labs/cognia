/** @jest-environment jsdom */
import { act, renderHook } from "@testing-library/react"
import {
  compositionForSession,
  externalSessionLinkForSession,
  useCompositionForSession,
  useExternalSessionLinkForSession,
  runtimeRefForSession,
  useAgentRuntimeStore,
  useRuntimeRefForSession,
} from "./agent-runtime-store"
import { builtinRuntimeRef } from "@/lib/ai/agent/runtime-catalog/types"
import { resetNewChatDraft, useNewChatDraftStore } from "@/stores/chat/new-chat-draft-store"
// Touch the outer agent barrel so its `export *` lines are covered.
import * as outerAgentBarrel from "./"

const CLAUDE_CODE = builtinRuntimeRef("claude-agent-sdk")
const COGNIA_LOOP = builtinRuntimeRef("ai-sdk")

function resetStore() {
  useAgentRuntimeStore.setState({
    runtimeRef: CLAUDE_CODE,
    runtimeRefChosen: false,
    projectRuntimeRefs: {},
    sessionRuntimeRefs: {},
    sessionCompositions: {},
    sessionExternalLinks: {},
    defaultComposition: { presetId: "standard" },
  })
}

beforeEach(() => {
  resetStore()
  resetNewChatDraft()
})

it("outer agent barrel re-exports useAgentRuntimeStore", () => {
  expect(outerAgentBarrel.useAgentRuntimeStore).toBe(useAgentRuntimeStore)
})

describe("device defaults", () => {
  it("starts a device on Claude Code, unpicked", () => {
    useAgentRuntimeStore.persist.clearStorage()
    const { result } = renderHook(() => useAgentRuntimeStore())
    expect(result.current.runtimeRef).toEqual(CLAUDE_CODE)
    expect(result.current.runtimeRefChosen).toBe(false)
    expect(result.current.defaultComposition).toEqual({ presetId: "standard" })
  })

  it("records a person's pick as chosen", () => {
    act(() => useAgentRuntimeStore.getState().setRuntimeRef(COGNIA_LOOP))
    expect(useAgentRuntimeStore.getState().runtimeRef).toEqual(COGNIA_LOOP)
    expect(useAgentRuntimeStore.getState().runtimeRefChosen).toBe(true)
  })

  it("remembers the lane picked in each project", () => {
    const store = useAgentRuntimeStore.getState()
    act(() => store.setProjectRuntimeRef("p1", COGNIA_LOOP))
    act(() => store.setProjectRuntimeRef("p2", { kind: "external", agentId: "codex" }))
    expect(useAgentRuntimeStore.getState().projectRuntimeRefs).toEqual({
      p1: COGNIA_LOOP,
      p2: { kind: "external", agentId: "codex" },
    })
  })

  it("persists only the device defaults, under the documented key and version", () => {
    const store = useAgentRuntimeStore.getState()
    act(() => store.setRuntimeRef(COGNIA_LOOP))
    act(() => store.setProjectRuntimeRef("p1", CLAUDE_CODE))
    act(() =>
      store.rememberSessionChoices([
        { id: "s1", runtimeRef: COGNIA_LOOP, composition: { presetId: "minimal" } },
      ])
    )
    const parsed = JSON.parse(window.localStorage.getItem("cognia-next.agent-runtime") as string)
    expect(parsed.version).toBe(4)
    expect(parsed.state).toEqual({
      runtimeRef: COGNIA_LOOP,
      runtimeRefChosen: true,
      projectRuntimeRefs: { p1: CLAUDE_CODE },
      defaultComposition: { presetId: "standard" },
    })
  })

  it("persists the full host admission stamp", () => {
    const hostRef = {
      kind: "host",
      configId: "eac_1",
      revision: "eacr_1",
      lifecycleGeneration: 2,
      name: "Pi",
    } as const
    act(() => useAgentRuntimeStore.getState().setRuntimeRef(hostRef))
    const stored = JSON.parse(window.localStorage.getItem("cognia-next.agent-runtime") as string)
    expect(stored.state.runtimeRef).toEqual(hostRef)
  })

  it("drops a saved lane this build cannot run", () => {
    const merge = useAgentRuntimeStore.persist.getOptions().merge!
    const merged = merge(
      {
        runtimeRef: { kind: "builtin", engine: "retired" },
        projectRuntimeRefs: {
          gone: { kind: "future", id: "x" },
          unnamed: { kind: "external" },
          kept: { kind: "external", agentId: "pi" },
        },
      },
      useAgentRuntimeStore.getState()
    )
    expect(merged.runtimeRef).toEqual({ kind: "builtin", engine: "claude-agent-sdk" })
    expect(merged.projectRuntimeRefs).toEqual({ kept: { kind: "external", agentId: "pi" } })
  })

  it("never hydrates a row cache or a live link from storage", () => {
    const merge = useAgentRuntimeStore.persist.getOptions().merge!
    const merged = merge(
      {
        runtimeRef: COGNIA_LOOP,
        sessionRuntimeRefs: { s1: { kind: "external", agentId: "pi" } },
        sessionCompositions: { s1: { presetId: "minimal" } },
        sessionExternalLinks: { chat: { agentId: "pi", sessionId: "foreign" } },
      },
      useAgentRuntimeStore.getState()
    )
    expect(merged.runtimeRef).toEqual(COGNIA_LOOP)
    expect(merged.sessionRuntimeRefs).toEqual({})
    expect(merged.sessionCompositions).toEqual({})
    expect(merged.sessionExternalLinks).toEqual({})
    // A version mismatch hands the merge nothing; the defaults stand.
    expect(merge(undefined, useAgentRuntimeStore.getState()).runtimeRef).toEqual(CLAUDE_CODE)
  })
})

describe("the row cache", () => {
  it("answers a session's lane and composition from the rows it was given", () => {
    act(() =>
      useAgentRuntimeStore.getState().rememberSessionChoices([
        { id: "s1", runtimeRef: COGNIA_LOOP, composition: { presetId: "minimal" } },
        { id: "s2", runtimeRef: { kind: "external", agentId: "a1" } },
      ])
    )
    expect(runtimeRefForSession("s1")).toEqual(COGNIA_LOOP)
    expect(compositionForSession("s1").presetId).toBe("minimal")
    expect(runtimeRefForSession("s2")).toEqual({ kind: "external", agentId: "a1" })
    // A row without a composition reads the device default.
    expect(compositionForSession("s2").presetId).toBe("standard")
  })

  it("falls back to the device default for a session it has not read", () => {
    expect(runtimeRefForSession("never-read")).toEqual(CLAUDE_CODE)
    expect(runtimeRefForSession(undefined)).toEqual(CLAUDE_CODE)
    expect(compositionForSession(undefined).presetId).toBe("standard")
  })

  it("drops an entry when the row no longer carries a choice", () => {
    const store = useAgentRuntimeStore.getState()
    act(() => store.rememberSessionChoices([{ id: "s1", runtimeRef: COGNIA_LOOP }]))
    act(() => store.rememberSessionChoices([{ id: "s1" }]))
    expect(useAgentRuntimeStore.getState().sessionRuntimeRefs).toEqual({})
    expect(runtimeRefForSession("s1")).toEqual(CLAUDE_CODE)
  })

  it("keeps the state object when the rows say nothing new", () => {
    const store = useAgentRuntimeStore.getState()
    act(() => store.rememberSessionChoices([{ id: "s1", runtimeRef: COGNIA_LOOP }]))
    const before = useAgentRuntimeStore.getState()
    act(() => store.rememberSessionChoices([{ id: "s1", runtimeRef: COGNIA_LOOP }]))
    expect(useAgentRuntimeStore.getState()).toBe(before)
  })

  it("re-renders a subscriber on its own session's composition", () => {
    const { result } = renderHook(() => useCompositionForSession("s1"))
    expect(result.current.presetId).toBe("standard")
    act(() =>
      useAgentRuntimeStore
        .getState()
        .rememberSessionChoices([{ id: "s1", composition: { presetId: "minimal" } }])
    )
    expect(result.current.presetId).toBe("minimal")
  })
})

describe("the welcome's draft (ADR-0270 §7)", () => {
  const CODEX = { kind: "external", agentId: "codex" } as const

  it("answers the welcome's lane and mode with no conversation, and no conversation's", () => {
    act(() =>
      useAgentRuntimeStore
        .getState()
        .rememberSessionChoices([
          { id: "s1", runtimeRef: COGNIA_LOOP, composition: { presetId: "full" } },
        ])
    )
    act(() =>
      useNewChatDraftStore
        .getState()
        .setNewChatDraft({ runtimeRef: CODEX, composition: { presetId: "minimal" } })
    )

    expect(runtimeRefForSession(undefined)).toEqual(CODEX)
    expect(compositionForSession(undefined).presetId).toBe("minimal")
    expect(runtimeRefForSession("s1")).toEqual(COGNIA_LOOP)
    expect(compositionForSession("s1").presetId).toBe("full")
    // A conversation this window has not read still takes the device default.
    expect(runtimeRefForSession("never-read")).toEqual(CLAUDE_CODE)
  })

  it("answers the draft character's runtime when the person picked no engine", () => {
    act(() =>
      useNewChatDraftStore
        .getState()
        .setNewChatDraft({ characterId: "c_reviewer", characterRuntimeRef: CODEX })
    )
    const lane = renderHook(() => useRuntimeRefForSession(undefined))
    expect(runtimeRefForSession(undefined)).toEqual(CODEX)
    expect(lane.result.current).toEqual(CODEX)

    act(() => useNewChatDraftStore.getState().setNewChatDraft({ runtimeRef: COGNIA_LOOP }))
    expect(runtimeRefForSession(undefined)).toEqual(COGNIA_LOOP)
    expect(lane.result.current).toEqual(COGNIA_LOOP)
  })

  it("re-renders the welcome's chips on a draft pick and when it is dropped", () => {
    const lane = renderHook(() => useRuntimeRefForSession(undefined))
    const mode = renderHook(() => useCompositionForSession(undefined))
    const own = renderHook(() => useRuntimeRefForSession("s1"))
    expect(lane.result.current).toEqual(CLAUDE_CODE)

    act(() =>
      useNewChatDraftStore
        .getState()
        .setNewChatDraft({ runtimeRef: CODEX, composition: { presetId: "minimal" } })
    )
    expect(lane.result.current).toEqual(CODEX)
    expect(mode.result.current.presetId).toBe("minimal")
    expect(own.result.current).toEqual(CLAUDE_CODE)

    act(() => resetNewChatDraft())
    expect(lane.result.current).toEqual(CLAUDE_CODE)
    expect(mode.result.current.presetId).toBe("standard")
  })
})

describe("device-local external session links", () => {
  it("publishes native and gateway identities reactively without persisting host-owned ids", () => {
    const store = useAgentRuntimeStore.getState()
    store.rememberSessionChoices([{ id: "chat", runtimeRef: { kind: "external", agentId: "pi" } }])
    const { result } = renderHook(() => useExternalSessionLinkForSession("chat"))
    act(() => store.setSessionExternalLink("chat", { agentId: "pi", sessionId: "native-1" }))
    expect(result.current).toEqual({ agentId: "pi", sessionId: "native-1" })
    act(() =>
      store.setSessionExternalLink("chat", {
        agentId: "pi",
        sessionId: "cognia-gateway:task:session",
      })
    )
    expect(result.current?.sessionId).toBe("cognia-gateway:task:session")
    const saved = JSON.parse(window.localStorage.getItem("cognia-next.agent-runtime")!)
    expect(saved.state).not.toHaveProperty("sessionExternalLinks")
    expect(JSON.stringify(saved)).not.toContain("native-1")
  })

  it("refuses late old-runtime events and clears the link on lane changes", () => {
    const store = useAgentRuntimeStore.getState()
    store.rememberSessionChoices([{ id: "chat", runtimeRef: { kind: "external", agentId: "pi" } }])
    store.setSessionExternalLink("chat", { agentId: "pi", sessionId: "native-1" })
    store.rememberSessionChoices([
      { id: "chat", runtimeRef: { kind: "external", agentId: "codex" } },
    ])
    store.setSessionExternalLink("chat", { agentId: "pi", sessionId: "late-pi" })
    expect(externalSessionLinkForSession("chat")).toBeUndefined()
    expect(useAgentRuntimeStore.getState().sessionExternalLinks).toEqual({})
  })

  it("reads the row's remembered session only for the agent it belongs to (EA43)", () => {
    const store = useAgentRuntimeStore.getState()
    const stored = { agentId: "pi", sessionId: "row-native" }
    store.rememberSessionChoices([{ id: "chat", runtimeRef: { kind: "external", agentId: "pi" } }])
    const { result } = renderHook(() => useExternalSessionLinkForSession("chat", stored))
    expect(result.current).toEqual(stored)
    act(() => store.setSessionExternalLink("chat", { agentId: "pi", sessionId: "native-2" }))
    expect(result.current?.sessionId).toBe("native-2")

    act(() =>
      store.rememberSessionChoices([
        { id: "chat", runtimeRef: { kind: "external", agentId: "codex" } },
      ])
    )
    expect(result.current).toBeUndefined()
    act(() =>
      store.rememberSessionChoices([
        { id: "chat", runtimeRef: { kind: "external", agentId: "pi" } },
      ])
    )
    expect(result.current).toEqual(stored)
  })

  it("retargets default conversations without touching an explicitly bound conversation", () => {
    const store = useAgentRuntimeStore.getState()
    store.setRuntimeRef({ kind: "external", agentId: "pi" })
    store.rememberSessionChoices([
      { id: "pinned", runtimeRef: { kind: "external", agentId: "pi" } },
    ])
    store.setSessionExternalLink("pinned", { agentId: "pi", sessionId: "pinned-native" })
    store.setSessionExternalLink("default", { agentId: "pi", sessionId: "default-native" })
    store.setRuntimeRef({ kind: "external", agentId: "codex" })
    expect(externalSessionLinkForSession("default")).toBeUndefined()
    expect(externalSessionLinkForSession("pinned")?.sessionId).toBe("pinned-native")
    store.rememberSessionChoices([{ id: "pinned" }])
    expect(externalSessionLinkForSession("pinned")).toBeUndefined()
  })
})

it("binds paired-host native links to exact configuration lifecycle without persisting them", () => {
  const store = useAgentRuntimeStore.getState()
  const stamp = { configId: "host-pi", revision: "revision-1", lifecycleGeneration: 1 }
  store.rememberSessionChoices([
    { id: "remote-chat", runtimeRef: { kind: "host", ...stamp, name: "Pi" } },
  ])
  store.setSessionExternalLink("remote-chat", {
    agentId: stamp.configId,
    sessionId: "remote-native",
    host: stamp,
  })
  expect(externalSessionLinkForSession("remote-chat")?.sessionId).toBe("remote-native")
  store.rememberSessionChoices([
    {
      id: "remote-chat",
      runtimeRef: { kind: "host", ...stamp, lifecycleGeneration: 2, name: "Pi" },
    },
  ])
  expect(externalSessionLinkForSession("remote-chat")).toBeUndefined()
  store.setSessionExternalLink("remote-chat", {
    agentId: stamp.configId,
    sessionId: "late",
    host: stamp,
  })
  expect(externalSessionLinkForSession("remote-chat")).toBeUndefined()
})

it("skips serialization when an unchanged session choice is observed again", () => {
  const toJSON = jest.fn(() => ({ presetId: "research" }))
  const rows = [{ id: "cached", composition: { presetId: "research", toJSON } }]
  const { rememberSessionChoices } = useAgentRuntimeStore.getState()
  rememberSessionChoices(rows)
  toJSON.mockClear()
  rememberSessionChoices(rows)
  expect(toJSON).not.toHaveBeenCalled()
})

it("no-ops when clearing an absent external link and skips localStorage writes for session cache updates", () => {
  const store = useAgentRuntimeStore.getState()
  const before = useAgentRuntimeStore.getState()
  store.setSessionExternalLink("never-linked", undefined)
  expect(useAgentRuntimeStore.getState()).toBe(before)

  const setItemSpy = jest.spyOn(Storage.prototype, "setItem")
  try {
    // Prime lastWritten once, then update only non-persisted session cache.
    store.setProjectRuntimeRef("proj-1", { kind: "builtin", engine: "claude-agent-sdk" })
    setItemSpy.mockClear()
    store.rememberSessionChoices([
      { id: "cached-only", runtimeRef: { kind: "builtin", engine: "claude-agent-sdk" } },
    ])
    expect(setItemSpy).not.toHaveBeenCalled()
  } finally {
    setItemSpy.mockRestore()
  }
})
