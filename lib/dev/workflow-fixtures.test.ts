import {
  buildWorkflowFixture,
  SEEDED_WORKFLOW_KINDS,
  type SeededWorkflowKind,
} from "./workflow-fixtures"
import { paramsSchemaFor } from "@/lib/workflow/nodes/params-schemas"
import { evaluateWorkflowScript } from "@/lib/workflow/nodes/shared/script-runtime"
import { resolveExpression } from "@/lib/workflow/runtime/expression"
import {
  WORKFLOW_NODE_KINDS,
  type WorkflowNodeKind,
} from "@cognia/plugin-contract/types/workflow/visual"

describe("workflow-fixtures", () => {
  it("registers a factory for every advertised kind", () => {
    for (const kind of SEEDED_WORKFLOW_KINDS) {
      const draft = buildWorkflowFixture(kind)
      expect(draft.name).toBeTruthy()
      expect(Array.isArray(draft.nodes)).toBe(true)
      expect(draft.nodes!.length).toBeGreaterThan(0)
    }
  })

  it("returns independent nested parameters for repeated editor seeds", () => {
    const first = buildWorkflowFixture("action.humanInput.request")
    const second = buildWorkflowFixture("action.humanInput.request")
    expect(first.nodes?.[1]?.data.params).toEqual(second.nodes?.[1]?.data.params)
    expect(first.nodes?.[1]?.data.params).not.toBe(second.nodes?.[1]?.data.params)
    expect(first.nodes?.[1]?.data.params?.fields).not.toBe(second.nodes?.[1]?.data.params?.fields)
  })

  it("throws for unknown kinds", () => {
    expect(() => buildWorkflowFixture("not-a-real-kind" as SeededWorkflowKind)).toThrow(
      /Unknown seeded workflow kind/
    )
  })

  it("each fixture's nodes use known workflow node kinds", () => {
    const valid = new Set(WORKFLOW_NODE_KINDS)
    for (const kind of SEEDED_WORKFLOW_KINDS) {
      const draft = buildWorkflowFixture(kind)
      for (const node of draft.nodes ?? []) {
        expect(valid.has(node.type as never)).toBe(true)
      }
    }
  })

  it("each fixture's edges reference existing node ids", () => {
    for (const kind of SEEDED_WORKFLOW_KINDS) {
      const draft = buildWorkflowFixture(kind)
      const ids = new Set((draft.nodes ?? []).map((n) => n.id))
      for (const edge of draft.edges ?? []) {
        expect(ids.has(edge.source)).toBe(true)
        expect(ids.has(edge.target)).toBe(true)
      }
    }
  })

  it("each fixture's node params satisfy the registered node schema", () => {
    const failures: Array<{
      fixture: SeededWorkflowKind
      node: string
      type: string
      issues: unknown[]
    }> = []
    for (const kind of SEEDED_WORKFLOW_KINDS) {
      const draft = buildWorkflowFixture(kind)
      for (const node of draft.nodes ?? []) {
        const params =
          node.data?.params ??
          (node as unknown as { params?: Record<string, unknown> }).params ??
          {}
        const result = paramsSchemaFor(node.type as WorkflowNodeKind).safeParse(params)
        if (!result.success) {
          failures.push({
            fixture: kind,
            node: node.id,
            type: node.type,
            issues: result.error.issues,
          })
        }
      }
    }
    expect(failures).toEqual([])
  })

  it("seeds a Code node whose script runs on the bindings the sandbox defines", async () => {
    const code = buildWorkflowFixture("data-code").nodes?.find((node) => node.type === "data.code")
    const params = code?.data.params as { code: string }
    // The same bindings the data.code executor passes.
    const run = (upstream: Record<string, unknown>) =>
      evaluateWorkflowScript(params.code, { upstream, trigger: {}, params, staticData: {} })
    await expect(run({})).resolves.toEqual({ doubled: 42 })
    await expect(run({ n_trigger: { value: 4 } })).resolves.toEqual({ doubled: 8 })
  })

  it("seeds a loop whose source is a list and whose body sits inside it", async () => {
    const nodes = buildWorkflowFixture("flow-loop").nodes!
    const code = nodes.find((node) => node.type === "data.code")!
    const items = await evaluateWorkflowScript(code.data.params.code as string, {
      upstream: {},
      trigger: {},
      params: {},
      staticData: {},
    })
    const loop = nodes.find((node) => node.type === "flow.loop")!
    const source = resolveExpression(loop.data.params.source as string, {
      upstream: { [code.id]: items },
      trigger: { workflowId: "wf", kind: "trigger.manual", payload: {}, originAt: 0 },
      staticData: {},
      params: {},
    })
    expect(source).toEqual(["a", "b", "c"])
    expect(nodes.find((node) => node.id === "n_body")?.parentId).toBe(loop.id)
  })

  it("replaces params of a fixture's only action", () => {
    const baseURL = "http://127.0.0.1:4242/v1"
    const params = buildWorkflowFixture("ai-prompt", { baseURL }).nodes?.[1]?.data.params
    expect(params).toMatchObject({ provider: "anthropic", baseURL })
    expect(buildWorkflowFixture("ai-prompt").nodes?.[1]?.data.params).not.toHaveProperty("baseURL")
  })

  it("refuses param overrides when it is unclear which action they are for", () => {
    expect(() => buildWorkflowFixture("multi-step", { baseURL: "x" })).toThrow(/exactly one/)
  })

  it("covers every action.* / ai.* / flow.* / data.* / io.* / annotation.* / trigger.* kind via at least one fixture", () => {
    const seen = new Set<string>()
    for (const kind of SEEDED_WORKFLOW_KINDS) {
      for (const node of buildWorkflowFixture(kind).nodes ?? []) {
        seen.add(node.type)
      }
    }
    // Every advertised kind in the visual taxonomy should appear in at least
    // one fixture. The only exclusions are synthesizer-emitted-only kinds that
    // are never placed by users in the editor and carry no palette/catalog
    // entry (see `types/workflow/visual.ts` and `lib/workflow/nodes/catalog.ts`).
    // A standalone seed fixture would be meaningless for these nodes because
    // their params are shaped by the synthesizer at run time and covered by the
    // relevant runtime specs:
    //   • `action.plan.step.dispatch` — emitted one-per-PlanStep by the Unified
    //     Plan Execution Hub (ADR-0045); covered by the plan-runtime specs.
    //   • the six `pattern.*` kinds — emitted by `synthesize-ultracode.ts`
    //     (ADR-0022 addendum); each is covered by its co-located executor spec
    //     under `lib/squads/patterns/`.)
    const skip = new Set<string>([
      "action.plan.step.dispatch",
      "pattern.multi-modal-sweep",
      "pattern.loop-until-dry",
      "pattern.adversarial-verify",
      "pattern.judge-panel",
      "pattern.completeness-critic",
      "pattern.synthesize",
    ])
    const missing = WORKFLOW_NODE_KINDS.filter((k) => !seen.has(k) && !skip.has(k))
    expect(missing).toEqual([])
  })
})
