import { createAttentionSource } from "./attention-source"
import type { AttentionItem } from "@/lib/attention/types"

function attentionItem(id: string, stale = false): AttentionItem {
  return {
    id,
    source: "team",
    kind: "hitl-gate",
    title: "Review",
    openedAt: 1,
    stale,
  }
}

describe("createAttentionSource", () => {
  it("emits only when actionable attention appears or fully clears", () => {
    let items: readonly AttentionItem[] = []
    let onChange: () => void = () => {
      throw new Error("Subscriber was not wired")
    }
    const emit = jest.fn()
    const dispose = jest.fn()
    const wire = createAttentionSource({
      subscribe: (listener) => {
        onChange = listener
        return dispose
      },
      getSnapshot: () => items,
    })

    const stop = wire(emit)
    expect(emit).not.toHaveBeenCalled()

    items = [attentionItem("team:1")]
    onChange()
    expect(emit).toHaveBeenLastCalledWith({
      source: "attention",
      kind: "waiting",
      xp: 0,
      meta: { pendingCount: 1 },
    })

    items = [attentionItem("team:1"), attentionItem("team:2")]
    onChange()
    expect(emit).toHaveBeenCalledTimes(1)

    items = [attentionItem("team:1", true)]
    onChange()
    expect(emit).toHaveBeenLastCalledWith({
      source: "attention",
      kind: "review",
      xp: 0,
      meta: { pendingCount: 0 },
    })
    expect(emit).toHaveBeenCalledTimes(2)

    stop()
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  it("surfaces actionable attention that already exists when wiring starts", () => {
    const emit = jest.fn()
    const wire = createAttentionSource({
      subscribe: () => () => {},
      getSnapshot: () => [attentionItem("team:existing"), attentionItem("team:stale", true)],
    })

    wire(emit)

    expect(emit).toHaveBeenCalledWith({
      source: "attention",
      kind: "waiting",
      xp: 0,
      meta: { pendingCount: 1 },
    })
  })

  it("includes attentionTarget routing metadata when the primary pending item carries task identity (F6)", () => {
    const emit = jest.fn()
    const wire = createAttentionSource({
      subscribe: () => () => {},
      getSnapshot: () => [
        {
          ...attentionItem("chat:req-1"),
          source: "chat",
          kind: "tool-approval",
          sessionId: "session-42",
        },
      ],
    })

    wire(emit)

    expect(emit).toHaveBeenCalledWith({
      source: "attention",
      kind: "waiting",
      xp: 0,
      meta: {
        pendingCount: 1,
        attentionTarget: {
          source: "chat",
          attentionId: "chat:req-1",
          sessionId: "session-42",
        },
      },
    })
  })

  it("re-emits waiting with the new primary target when the first of multiple approvals is resolved, and carries Fleet session identity (F34)", () => {
    let items: readonly AttentionItem[] = [
      {
        ...attentionItem("chat:req-a"),
        source: "chat",
        kind: "tool-approval",
        sessionId: "session-a",
      },
      {
        ...attentionItem("fleet:codex:fleet-9"),
        source: "fleet",
        kind: "fleet-permission",
        fleetSession: {
          agent: "codex",
          sessionId: "fleet-9",
          status: "waiting-permission",
          capabilities: { focusTerminal: true, openTranscript: false },
          lastEventAt: 2,
        } as never,
      },
    ]
    let onChange: () => void = () => {}
    const emit = jest.fn()
    const wire = createAttentionSource({
      subscribe: (listener) => {
        onChange = listener
        return () => {}
      },
      getSnapshot: () => items,
    })

    wire(emit)
    expect(emit).toHaveBeenCalledTimes(1)
    expect(emit).toHaveBeenLastCalledWith({
      source: "attention",
      kind: "waiting",
      xp: 0,
      meta: {
        pendingCount: 2,
        attentionTarget: {
          source: "chat",
          attentionId: "chat:req-a",
          sessionId: "session-a",
        },
      },
    })

    // Resolve A while Fleet B remains pending → must emit fresh target for B.
    items = [items[1]!]
    onChange()
    expect(emit).toHaveBeenCalledTimes(2)
    expect(emit).toHaveBeenLastCalledWith({
      source: "attention",
      kind: "waiting",
      xp: 0,
      meta: {
        pendingCount: 1,
        attentionTarget: {
          source: "fleet",
          attentionId: "fleet:codex:fleet-9",
          sessionId: "fleet-9",
          fleetAgent: "codex",
        },
      },
    })
  })
})
