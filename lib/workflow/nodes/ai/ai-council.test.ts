const mockDefaultCouncilRunPrompt = jest.fn(
  async (_ledger: unknown, _runId?: string) => async () => ({
    completion: "x",
  })
)
jest.mock("@/lib/ai/council/run-council", () => ({
  ...jest.requireActual("@/lib/ai/council/run-council"),
  defaultCouncilRunPrompt: (ledger: unknown, runId?: string) =>
    mockDefaultCouncilRunPrompt(ledger, runId),
}))

import { defaultAiCouncilDeps, executeAiCouncil, type AiCouncilParams } from "./ai-council"
import type { RunCouncilDeps } from "@/lib/ai/council/run-council"
import type { StepExecutionContext } from "@/types/workflow/visual"

const COUNCIL_SYS_HEAD = "You are the Council synthesizer"

function makeCtx(params: AiCouncilParams, extra: Partial<StepExecutionContext> = {}) {
  const streamed: string[] = []
  const logs: Array<{ level: string; message: string }> = []
  const ctx = {
    runId: "run1",
    stepId: "step1",
    params,
    signal: new AbortController().signal,
    log: (level: string, message: string) => logs.push({ level, message }),
    emitStream: (delta: string) => streamed.push(delta),
    ...extra,
  } as unknown as StepExecutionContext
  return { ctx, streamed, logs }
}

/** Deps factory: councillors echo their alias; synthesizer returns a report. */
function fakeDepsFactory(): (ctx: StepExecutionContext) => Promise<RunCouncilDeps> {
  return async () => ({
    runPrompt: async (input) => {
      if (input.systemPrompt?.startsWith(COUNCIL_SYS_HEAD)) {
        return {
          completion: "## Council Response\nDo X\n## Council Summary\nConfidence: unanimous",
          model: "synth",
        }
      }
      return { completion: `from ${input.modelAlias}`, model: input.modelAlias }
    },
  })
}

const baseParams: AiCouncilParams = {
  prompt: "Queue or outbox?",
  councillors: [
    { name: "alpha", modelAlias: "fast" },
    { name: "beta", modelAlias: "smart" },
  ],
  synthesizerAlias: "synth",
}

describe("executeAiCouncil", () => {
  it("runs the council and returns the structured result", async () => {
    const { ctx, streamed } = makeCtx(baseParams)
    const res = await executeAiCouncil(ctx, fakeDepsFactory())
    const out = res.output as {
      markdown: string
      confidence: string
      respondedCount: number
      totalCount: number
    }
    expect(out.totalCount).toBe(2)
    expect(out.respondedCount).toBe(2)
    expect(out.confidence).toBe("unanimous")
    expect(out.markdown).toMatch(/Council Response/)
    // The report is emitted to the run stream.
    expect(streamed.join("")).toMatch(/Council Response/)
  })

  it("starts no further councillor or synthesis once the step is cancelled", async () => {
    const controller = new AbortController()
    const { ctx } = makeCtx(
      { ...baseParams, executionMode: "serial" },
      { signal: controller.signal }
    )
    const starts: Array<{ alias: string; aborted: boolean }> = []
    await expect(
      executeAiCouncil(ctx, async () => ({
        async runPrompt({ modelAlias, signal }) {
          starts.push({ alias: modelAlias, aborted: controller.signal.aborted })
          expect(signal?.aborted).toBe(false)
          if (modelAlias === "fast") controller.abort(new Error("step cancelled"))
          return { completion: "fixture answer" }
        },
      }))
    ).rejects.toThrow("step cancelled")
    expect(starts).toEqual([{ alias: "fast", aborted: false }])
  })

  it("throws (non-retryable) when no councillors are provided", async () => {
    const { ctx } = makeCtx({ ...baseParams, councillors: [] })
    await expect(executeAiCouncil(ctx, fakeDepsFactory())).rejects.toMatchObject({
      retryable: false,
    })
  })

  it("throws when the synthesizer alias is missing", async () => {
    const { ctx } = makeCtx({ ...baseParams, synthesizerAlias: undefined })
    await expect(executeAiCouncil(ctx, fakeDepsFactory())).rejects.toThrow(/synthesizerAlias/)
  })

  it("throws when the prompt is empty", async () => {
    const { ctx } = makeCtx({ ...baseParams, prompt: "   " })
    await expect(executeAiCouncil(ctx, fakeDepsFactory())).rejects.toThrow(/non-empty prompt/)
  })

  it("ignores malformed councillor entries", async () => {
    const { ctx } = makeCtx({
      ...baseParams,
      councillors: [{ name: "ok", modelAlias: "fast" }, { name: "bad" } as never, null as never],
    })
    const res = await executeAiCouncil(ctx, fakeDepsFactory())
    expect((res.output as { totalCount: number }).totalCount).toBe(1)
  })

  it("redacts PII in the prompt under redact mode and flags it", async () => {
    const { ctx } = makeCtx({
      ...baseParams,
      prompt: "Email me at jane@example.com",
      piiGate: "redact",
    })
    const res = await executeAiCouncil(ctx, fakeDepsFactory())
    expect((res.output as { piiRedacted?: boolean }).piiRedacted).toBe(true)
  })

  it("blocks the step when block mode sees PII", async () => {
    const { ctx } = makeCtx({
      ...baseParams,
      prompt: "ssn 123-45-6789 email a@b.com",
      piiGate: "block",
    })
    await expect(executeAiCouncil(ctx, fakeDepsFactory())).rejects.toMatchObject({
      retryable: false,
    })
  })

  // X13: the node's mode governs the role prompts and the synthesis guidance
  // too, not just the prompt.
  it("blocks the step on PII in a councillor's role prompt before building dependencies", async () => {
    const { ctx } = makeCtx({
      ...baseParams,
      councillors: [
        { name: "a", modelAlias: "fast", systemPrompt: "Mail alice.smith@example.com" },
      ],
      piiGate: "block",
    })
    const depsFactory = jest.fn(fakeDepsFactory())
    await expect(executeAiCouncil(ctx, depsFactory)).rejects.toMatchObject({ retryable: false })
    expect(depsFactory).not.toHaveBeenCalled()
  })

  it("redacts the role prompts and the synthesis guidance under redact mode", async () => {
    const sent: string[] = []
    const { ctx } = makeCtx({
      ...baseParams,
      councillors: [
        { name: "a", modelAlias: "fast", systemPrompt: "Mail alice.smith@example.com" },
      ],
      synthesisInstructions: "Cc bob.jones@example.com",
      piiGate: "redact",
    })
    const res = await executeAiCouncil(ctx, async () => {
      const deps = await fakeDepsFactory()(ctx)
      return {
        ...deps,
        runPrompt: async (input) => {
          sent.push(JSON.stringify(input))
          return deps.runPrompt(input)
        },
      }
    })
    expect(sent.join("\n")).not.toMatch(/alice\.smith@example\.com|bob\.jones@example\.com/)
    expect((res.output as { piiRedacted?: boolean }).piiRedacted).toBe(true)
  })

  it("leaves the role prompts alone when the node's gate is off", async () => {
    const sent: string[] = []
    const { ctx } = makeCtx({
      ...baseParams,
      councillors: [
        { name: "a", modelAlias: "fast", systemPrompt: "Mail alice.smith@example.com" },
      ],
      piiGate: "off",
    })
    await executeAiCouncil(ctx, async () => {
      const deps = await fakeDepsFactory()(ctx)
      return {
        ...deps,
        runPrompt: async (input) => {
          sent.push(input.userPrompt)
          return deps.runPrompt(input)
        },
      }
    })
    expect(sent.join("\n")).toContain("alice.smith@example.com")
  })

  it("enforces the inherited PII policy before creating council dependencies", async () => {
    const { ctx } = makeCtx(
      { ...baseParams, prompt: "email a@b.com", piiGate: "off" },
      {
        securityContext: {
          piiEgressRequired: true,
          sourceTriggerKind: "trigger.connector.inbound",
        },
      }
    )
    const depsFactory = jest.fn(fakeDepsFactory())
    await expect(executeAiCouncil(ctx, depsFactory)).rejects.toMatchObject({
      code: "pii_blocked",
      retryable: false,
    })
    expect(depsFactory).not.toHaveBeenCalled()
  })
})

describe("defaultAiCouncilDeps", () => {
  it("ledgers every councillor and synthesizer call as this step's agentsWorkflows work", async () => {
    const { ctx } = makeCtx(baseParams, { projectId: "ws-2" })
    await defaultAiCouncilDeps(ctx)
    // Every call reserves from the workflow run's tree budget (ADR-0243).
    expect(mockDefaultCouncilRunPrompt).toHaveBeenCalledWith(
      {
        surface: "agentsWorkflows",
        origin: "workflow",
        featureId: "workflow:step1",
        workspaceId: "ws-2",
      },
      `execution:workflow:${ctx.runId}`
    )
  })
})
