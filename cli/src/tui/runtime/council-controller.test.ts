/**
 * @jest-environment node
 */
import { councilRun, type CouncilDeps } from "./council-controller"
import type { TuiAction } from "../state/types"
import type { ResolvedConfig } from "../../config/schema"

const SETTINGS = { routerFusion: { enabled: true } } as never

const ANSWER = {
  kind: "answered" as const,
  runId: "run-1",
  mode: "panel" as const,
  text: "Rayleigh scattering.",
  qualityStatus: "accepted" as const,
  usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
  spentMicrousd: 1_000,
  modelCalls: 4,
  warnings: [],
}

function harness(over: Partial<CouncilDeps> = {}) {
  const actions: TuiAction[] = []
  const ask = jest.fn(async (_input: Record<string, unknown>) => ANSWER as never)
  const resolveSettings = jest.fn(() => SETTINGS)
  const deps: CouncilDeps = {
    dispatch: (a: TuiAction) => actions.push(a),
    config: {} as ResolvedConfig,
    sessionId: "tui-1",
    signal: new AbortController().signal,
    ensureDb: async () => undefined,
    resolveSettings,
    ask: ask as unknown as CouncilDeps["ask"],
    ...over,
  }
  return { actions, deps, ask, resolveSettings }
}

describe("councilRun", () => {
  it("prints usage, with how a Panel is set up, when the question is empty", async () => {
    const h = harness()
    await councilRun("   ", h.deps)
    expect(h.actions).toEqual([
      { type: "NOTICE", message: expect.stringContaining("Usage: /council <question>") },
    ])
    expect((h.actions[0] as { message: string }).message).toContain("fast and balanced")
    expect(h.ask).not.toHaveBeenCalled()
  })

  it("asks a Panel on the TUI's settings, scoped to the conversation, and opens its report", async () => {
    const h = harness()
    await councilRun("why is the sky blue", h.deps)
    expect(h.resolveSettings).toHaveBeenCalledWith("tui-1", {})
    expect(h.ask).toHaveBeenCalledWith(
      expect.objectContaining({
        question: "why is the sky blue",
        origin: "agent",
        featureId: "cli-council",
        settings: SETTINGS,
        workspaceId: null,
        scopeId: "tui-1",
      })
    )
    const overlay = h.actions.find((a) => a.type === "OVERLAY_OPEN") as {
      overlay: { kind: string; title: string; body: string; insertText?: string }
    }
    expect(overlay.overlay).toMatchObject({
      kind: "document",
      title: "Panel",
      insertText: "Rayleigh scattering.",
    })
    expect(overlay.overlay.body).toContain("Rayleigh scattering.")
    expect(overlay.overlay.body).toContain("Panel · verified")
    expect(h.actions.at(-1)).toEqual({ type: "ACTIVITY_END", status: "done" })
  })

  it("prints CLI Router + Fusion config summary on /council config", async () => {
    const h = harness({
      config: {
        routerFusion: {
          enabled: true,
          budgetMode: "strict",
          models: { fast: "openai/gpt-4o-mini" },
        },
      } as ResolvedConfig,
    })
    await councilRun("config", h.deps)
    expect(h.ask).not.toHaveBeenCalled()
    expect(h.actions).toEqual([
      {
        type: "NOTICE",
        message: expect.stringContaining("openai/gpt-4o-mini"),
      },
    ])
  })

  it("stops cleanly when aborted while opening the database (P52)", async () => {
    const ac = new AbortController()
    const h = harness({
      signal: ac.signal,
      ensureDb: async () => {
        ac.abort()
      },
    })
    await councilRun("why", h.deps)
    expect(h.ask).not.toHaveBeenCalled()
    expect(h.actions).toEqual([])
  })

  it("suppresses the result overlay when aborted during askPanel (P52)", async () => {
    const ac = new AbortController()
    const h = harness({
      signal: ac.signal,
      ask: (async () => {
        ac.abort()
        return ANSWER
      }) as unknown as CouncilDeps["ask"],
    })
    await councilRun("why", h.deps)
    expect(h.actions.some((a) => a.type === "OVERLAY_OPEN")).toBe(false)
    expect(h.actions.at(-1)).toEqual({
      type: "ACTIVITY_END",
      status: "error",
      summary: "Panel cancelled.",
    })
  })

  it("shows why nothing was answered and ends the activity in error", async () => {
    const h = harness({ ask: (async () => ({ kind: "off" })) as unknown as CouncilDeps["ask"] })
    await councilRun("q", h.deps)
    const overlay = h.actions.find((a) => a.type === "OVERLAY_OPEN") as {
      overlay: { body: string }
    }
    expect(overlay.overlay.body).toMatch(/Router \+ Fusion is off/)
    expect(h.actions.at(-1)).toEqual({ type: "ACTIVITY_END", status: "error" })
  })

  it("reports a failure notice and ends the activity in error", async () => {
    const h = harness({
      ask: (async () => {
        throw new Error("boom")
      }) as unknown as CouncilDeps["ask"],
    })
    await councilRun("q", h.deps)
    expect(h.actions).toContainEqual({ type: "NOTICE", message: "Panel failed: boom" })
    expect(h.actions.at(-1)).toEqual({ type: "ACTIVITY_END", status: "error" })
  })
})
