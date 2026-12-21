import type { BotExecutorContext } from "./types"
import { BotExecutorUnavailableError } from "./types"
import { runHandlerBot } from "./handler"
import { pluginChildRunOrigin, pluginExecutionContext } from "@/lib/plugin/core/invocation-identity"

function ctx(overrides: Partial<BotExecutorContext> = {}): BotExecutorContext {
  return {
    runId: "run_1",
    installationId: "boti_1",
    botId: "acme:digest",
    event: {} as BotExecutorContext["event"],
    config: {},
    signal: new AbortController().signal,
    step: {} as BotExecutorContext["step"],
    log: jest.fn(),
    progress: jest.fn(),
    installation: {} as BotExecutorContext["installation"],
    definition: {
      id: "acme:digest",
      name: "Digest",
      version: "1.0.0",
      executor: "handler",
      triggers: [],
      source: "plugin",
    },
    composition: { selection: { presetId: "standard" }, provenance: {} } as never,
    policy: {},
    ...overrides,
  }
}

describe("runHandlerBot", () => {
  it("passes the context straight through to the plugin's handler", async () => {
    const handler = jest.fn(async () => {
      await Promise.resolve()
      expect(pluginExecutionContext("acme")).toEqual({ executionRunId: "run_1" })
      return { summary: "done" }
    })
    const context = ctx({
      definition: { ...ctx().definition, handler },
    })

    expect(await runHandlerBot(context)).toEqual({ summary: "done" })
    expect(handler).toHaveBeenCalledWith(context)
  })

  it("reports unavailable, not failed, when the module never resolved", async () => {
    // Retrying the same delivery will not make a disabled plugin appear.
    await expect(runHandlerBot(ctx())).rejects.toThrow(BotExecutorUnavailableError)
  })

  it("disambiguates overlapping concurrent handler runs via ctx.signal", async () => {
    const controllerA = new AbortController()
    const controllerB = new AbortController()
    let releaseA!: () => void
    let bothRunning!: () => void
    let entered = 0
    const barrier = new Promise<void>((resolve) => {
      bothRunning = resolve
    })
    const seen = new Map<string, string | undefined>()

    const makeHandler = (label: string) => async (runCtx: { signal: AbortSignal }) => {
      entered += 1
      if (entered === 2) bothRunning()
      await barrier
      seen.set(label, pluginChildRunOrigin("acme", runCtx.signal)?.executionRunId)
      if (label === "a") await new Promise<void>((resolve) => (releaseA = resolve))
      return { summary: label }
    }

    const pA = runHandlerBot(
      ctx({
        runId: "run_a",
        signal: controllerA.signal,
        definition: { ...ctx().definition, handler: makeHandler("a") },
      })
    )
    const pB = runHandlerBot(
      ctx({
        runId: "run_b",
        signal: controllerB.signal,
        definition: { ...ctx().definition, handler: makeHandler("b") },
      })
    )
    await pB
    releaseA()
    await pA
    expect(seen.get("a")).toBe("run_a")
    expect(seen.get("b")).toBe("run_b")
  })
})
