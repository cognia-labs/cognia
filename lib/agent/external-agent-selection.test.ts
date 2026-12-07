/**
 * @jest-environment jsdom
 */

import {
  clearExternalAgentSelectionIfActive,
  selectExternalAgent,
} from "./external-agent-selection"
import { useAgentRuntimeStore } from "@/stores/agent"
import { useExternalAgentStore } from "@/stores/agent/external-agent-store"
import { builtinRuntimeRef } from "@/lib/ai/agent/runtime-catalog/types"

const mockRelease = jest.fn(async (_agentId: string, _fallback: unknown) => [] as string[])
jest.mock("@/lib/db/sessions", () => ({
  releaseSessionsFromExternalAgent: (agentId: string, fallback: unknown) =>
    mockRelease(agentId, fallback),
}))

const BUILTIN_RUNTIME_REF = builtinRuntimeRef("claude-agent-sdk")

function selection() {
  const ref = useAgentRuntimeStore.getState().runtimeRef
  return {
    runtime: ref.kind === "external" ? ref.agentId : null,
    external: useExternalAgentStore.getState().activeAgentId,
  }
}

beforeEach(() => {
  useAgentRuntimeStore.setState({
    sessionRuntimeRefs: {},
    sessionCompositions: {},
    projectRuntimeRefs: {},
  })
  useAgentRuntimeStore.getState().setRuntimeRef(BUILTIN_RUNTIME_REF)
  useExternalAgentStore.getState().setActiveAgent(null)
})

describe("selectExternalAgent", () => {
  // The point of the module: chat dispatch reads the runtime store while the
  // manager UI reads the external-agent store, so a selection that lands in
  // only one of them is a UI that lies about where the next turn goes.
  it("retargets an already-external lane in both stores", () => {
    useAgentRuntimeStore.getState().setRuntimeRef({ kind: "external", agentId: "agent-0" })
    selectExternalAgent("agent-1")
    expect(selection()).toEqual({ runtime: "agent-1", external: "agent-1" })
  })

  it("does not switch the runtime lane", () => {
    selectExternalAgent("agent-1")
    // Picking an agent in the manager must not reroute a chat that is running
    // on Cognia's own runtime. Only the manager's own selection moves.
    expect(useAgentRuntimeStore.getState().runtimeRef).toEqual(BUILTIN_RUNTIME_REF)
    expect(useExternalAgentStore.getState().activeAgentId).toBe("agent-1")
  })

  it("clears the manager selection without touching the lane", () => {
    selectExternalAgent("agent-1")
    selectExternalAgent(null)
    expect(selection()).toEqual({ runtime: null, external: null })
  })
})

describe("clearExternalAgentSelectionIfActive", () => {
  it("drops the lane back to the default when the removed agent was running it", () => {
    useAgentRuntimeStore.getState().setRuntimeRef({ kind: "external", agentId: "agent-1" })
    useExternalAgentStore.getState().setActiveAgent("agent-1")
    clearExternalAgentSelectionIfActive("agent-1")
    expect(useAgentRuntimeStore.getState().runtimeRef).toEqual(BUILTIN_RUNTIME_REF)
    expect(selection()).toEqual({ runtime: null, external: null })
  })

  it("leaves a different selection alone", () => {
    useAgentRuntimeStore.getState().setRuntimeRef({ kind: "external", agentId: "agent-1" })
    useExternalAgentStore.getState().setActiveAgent("agent-1")
    clearExternalAgentSelectionIfActive("agent-2")
    expect(selection()).toEqual({ runtime: "agent-1", external: "agent-1" })
  })

  // The two stores can be out of sync from a persisted state written before
  // this module existed, so clearing must still fix the half that matches.
  it("clears whichever store holds the removed agent", () => {
    useAgentRuntimeStore.getState().setRuntimeRef({ kind: "external", agentId: "agent-1" })
    useExternalAgentStore.getState().setActiveAgent("agent-2")
    clearExternalAgentSelectionIfActive("agent-1")
    expect(selection()).toEqual({ runtime: null, external: "agent-2" })
  })

  // A thread that ran on the deleted agent is dangling too, and a send from a
  // chip that is not mounted (a scheduled leg, a background run) would still be
  // handed the id. Its row and the project's next-thread pick fall back too.
  it("moves every thread and project pick that named the removed agent", async () => {
    const store = useAgentRuntimeStore.getState()
    store.rememberSessionChoices([
      { id: "s1", runtimeRef: { kind: "external", agentId: "agent-1" } },
      { id: "s2", runtimeRef: { kind: "external", agentId: "agent-2" } },
    ])
    store.setProjectRuntimeRef("p1", { kind: "external", agentId: "agent-1" })
    store.setProjectRuntimeRef("p2", { kind: "external", agentId: "agent-2" })
    clearExternalAgentSelectionIfActive("agent-1")
    expect(useAgentRuntimeStore.getState().sessionRuntimeRefs).toEqual({
      s1: BUILTIN_RUNTIME_REF,
      s2: { kind: "external", agentId: "agent-2" },
    })
    expect(useAgentRuntimeStore.getState().projectRuntimeRefs).toEqual({
      p1: BUILTIN_RUNTIME_REF,
      p2: { kind: "external", agentId: "agent-2" },
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(mockRelease).toHaveBeenCalledWith("agent-1", BUILTIN_RUNTIME_REF)
  })

  it("falls back to the device's builtin engine when it has one", () => {
    useAgentRuntimeStore.getState().setRuntimeRef(builtinRuntimeRef("ai-sdk"))
    useAgentRuntimeStore
      .getState()
      .rememberSessionChoices([{ id: "s1", runtimeRef: { kind: "external", agentId: "agent-1" } }])
    clearExternalAgentSelectionIfActive("agent-1")
    expect(useAgentRuntimeStore.getState().sessionRuntimeRefs.s1).toEqual(
      builtinRuntimeRef("ai-sdk")
    )
  })

  it("never touches the lane while it is on the builtin runtime", () => {
    useExternalAgentStore.getState().setActiveAgent("agent-1")
    clearExternalAgentSelectionIfActive("agent-1")
    expect(useAgentRuntimeStore.getState().runtimeRef).toEqual(BUILTIN_RUNTIME_REF)
    expect(useExternalAgentStore.getState().activeAgentId).toBeNull()
  })
})
