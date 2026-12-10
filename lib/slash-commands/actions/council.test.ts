import { councilWorkspaceIdOf, executeCouncilCommand, type CouncilCommandDeps } from "./council"
import type { SlashContext } from "../builtin"

function makeCtx(args: string, chatStatus: SlashContext["chatStatus"] = "idle") {
  const messages: string[] = []
  const ctx = {
    args,
    chatStatus,
    activeSessionId: "s1",
    currentPermissionMode: null,
    startNewSession: () => {},
    openSettings: () => {},
    setPermissionMode: () => {},
    pushSystemMessage: (m: string) => messages.push(typeof m === "string" ? m : JSON.stringify(m)),
  } as unknown as SlashContext
  return { ctx, messages }
}

const SETTINGS = { routerFusion: { enabled: true } }

function deps(ask: CouncilCommandDeps["ask"]): CouncilCommandDeps {
  return {
    loadSettings: async () => SETTINGS,
    workspaceIdOf: async () => "ws-7",
    ask,
  }
}

const ANSWER = {
  kind: "answered" as const,
  runId: "run-1",
  mode: "panel" as const,
  text: "Use an outbox.",
  qualityStatus: "accepted" as const,
  usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
  spentMicrousd: 2_000,
  modelCalls: 4,
  warnings: [],
}

describe("executeCouncilCommand", () => {
  it("refuses to run mid-turn", async () => {
    const ask = jest.fn()
    const { ctx, messages } = makeCtx("q", "streaming")
    await executeCouncilCommand(ctx, deps(ask))
    expect(messages[0]).toMatch(/turn is in progress/)
    expect(ask).not.toHaveBeenCalled()
  })

  it("shows usage, with how a Panel is set up, when no question is given", async () => {
    const ask = jest.fn()
    const { ctx, messages } = makeCtx("   ")
    await executeCouncilCommand(ctx, deps(ask))
    expect(messages[0]).toMatch(/Usage: `\/council <question>`/)
    expect(messages[0]).toMatch(/fast and balanced model aliases/)
    expect(ask).not.toHaveBeenCalled()
  })

  it("asks a Panel scoped to the conversation and posts its report", async () => {
    const ask = jest.fn(async () => ANSWER)
    const { ctx, messages } = makeCtx("queue or outbox?")
    await executeCouncilCommand(ctx, deps(ask))
    expect(ask).toHaveBeenCalledWith({
      question: "queue or outbox?",
      origin: "agent",
      featureId: "slash-council",
      settings: SETTINGS,
      workspaceId: "ws-7",
      scopeId: "s1",
    })
    expect(messages[0]).toMatch(/Asking a Panel/)
    expect(messages[1]).toMatch(/^Use an outbox\./)
    expect(messages[1]).toMatch(/Panel · verified · 4 model calls/)
  })

  it("says Router + Fusion is off instead of answering with one model", async () => {
    const { ctx, messages } = makeCtx("q")
    await executeCouncilCommand(
      ctx,
      deps(async () => ({ kind: "off" }))
    )
    expect(messages[1]).toMatch(/Router \+ Fusion is off, so no Panel ran/)
  })

  it("reports a failure gracefully", async () => {
    const { ctx, messages } = makeCtx("q")
    await executeCouncilCommand(
      ctx,
      deps(async () => {
        throw new Error("Router + Fusion is unavailable (import_failed).")
      })
    )
    expect(messages.at(-1)).toBe("Panel failed: Router + Fusion is unavailable (import_failed).")
  })
})

describe("councilWorkspaceIdOf", () => {
  it("reads the conversation's own workspace", async () => {
    const loadSession = jest.fn(async () => ({ projectId: "ws-7" }))
    await expect(councilWorkspaceIdOf("s1", loadSession)).resolves.toBe("ws-7")
    expect(loadSession).toHaveBeenCalledWith("s1")
  })

  it("attributes no workspace when there is no conversation or it cannot be read", async () => {
    const loadSession = jest.fn(async () => {
      throw new Error("db closed")
    })
    await expect(councilWorkspaceIdOf(null, loadSession)).resolves.toBeNull()
    expect(loadSession).not.toHaveBeenCalled()
    await expect(councilWorkspaceIdOf("s1", loadSession)).resolves.toBeNull()
  })
})
