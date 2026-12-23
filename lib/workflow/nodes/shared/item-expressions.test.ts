import type { StepExecutionContext } from "@cognia/plugin-contract/types/workflow/visual"
import type { ExpressionScope } from "@/lib/workflow/runtime/expression"
import { evalItemExpression, keepItemExpressions, withItemScope } from "./item-expressions"

const trigger: StepExecutionContext["trigger"] = {
  workflowId: "wf",
  kind: "trigger.manual",
  payload: { prefix: "p" },
  originAt: 0,
}

const ctx = {
  params: {},
  upstream: { rows: [{ title: "a" }] },
  trigger,
} as unknown as StepExecutionContext

const scope: ExpressionScope = {
  upstream: { rows: [], $item: "enclosing loop item" },
  nodes: { config: { suffix: "!" } },
  variables: { UNIT: "kg" },
  trigger,
  staticData: { seen: 3 },
  params: {},
}

describe("keepItemExpressions", () => {
  it.each([
    [
      "data.transform" as const,
      { operation: "map", expression: "{{ $item.a }}" },
      { operation: "map", expression: undefined },
    ],
    [
      "data.aggregate" as const,
      { keyExpression: "{{ $item.a }}", numericField: "{{ $item.b }}", operation: "group-by" },
      { keyExpression: undefined, numericField: undefined, operation: "group-by" },
    ],
    [
      "flow.join" as const,
      { joinPolicy: "all", aggregate: { operation: "dedupe", keyExpression: "{{ $item.a }}" } },
      { joinPolicy: "all", aggregate: { operation: "dedupe", keyExpression: undefined } },
    ],
  ])("puts %s's per-item params back as authored", (kind, authored, resolved) => {
    expect(keepItemExpressions(kind, authored, resolved)).toEqual(authored)
  })

  it("leaves every other param resolved, without touching either input", () => {
    const authored = { operation: "{{ $vars.OP }}", expression: "{{ $item.a }}" }
    const resolved = { operation: "map", expression: undefined }
    expect(keepItemExpressions("data.transform", authored, resolved)).toEqual({
      operation: "map",
      expression: "{{ $item.a }}",
    })
    expect(resolved.expression).toBeUndefined()
  })

  it("keeps the reducer script resolved: it has no `$item`, only template substitutions", () => {
    const authored = { operation: "custom", reducerExpression: "acc + {{ $vars.STEP }}" }
    const resolved = { operation: "custom", reducerExpression: "acc + 2" }
    expect(keepItemExpressions("data.aggregate", authored, resolved)).toEqual(resolved)
  })

  it("does not invent params the author left out", () => {
    expect(keepItemExpressions("flow.join", { joinPolicy: "all" }, { joinPolicy: "all" })).toEqual({
      joinPolicy: "all",
    })
    expect(keepItemExpressions("data.aggregate", {}, {})).toEqual({})
  })

  it("returns other kinds' params unchanged", () => {
    const resolved = { expression: "resolved" }
    expect(keepItemExpressions("data.template", { expression: "authored" }, resolved)).toBe(
      resolved
    )
  })
})

describe("evalItemExpression", () => {
  const scoped = withItemScope("data.transform", ctx, scope)

  it("accepts the braced and the bare form", () => {
    expect(evalItemExpression("{{ $item.title }}", { title: "a" }, scoped)).toBe("a")
    expect(evalItemExpression("$item.title", { title: "a" }, scoped)).toBe("a")
    expect(evalItemExpression("$item", 7, scoped)).toBe(7)
  })

  it("binds `$item` to the list item, not to an enclosing loop's item", () => {
    expect(evalItemExpression("{{ $item }}", "mine", scoped)).toBe("mine")
  })

  it("resolves everything else as a param would", () => {
    expect(
      evalItemExpression(
        "{{ $trigger.payload.prefix }}-{{ $item.n }}{{ $vars.UNIT }}{{ $node['config'].suffix }}#{{ $static.seen }}",
        { n: 5 },
        scoped
      )
    ).toBe("p-5kg!#3")
  })

  it("yields the item for an empty expression, and other text as written", () => {
    expect(evalItemExpression("", { a: 1 }, scoped)).toEqual({ a: 1 })
    expect(evalItemExpression("constant", { a: 1 }, scoped)).toBe("constant")
  })

  it("falls back to the step's own data when no scope was attached", () => {
    expect(evalItemExpression("{{ $item.x }}{{ $node['rows'][0].title }}", { x: 1 }, ctx)).toBe(
      "1a"
    )
  })
})

describe("withItemScope", () => {
  it("does not hand the run's outputs to kinds without per-item params", () => {
    expect(withItemScope("ai.prompt", ctx, scope)).toBe(ctx)
    expect(Object.keys(withItemScope("acme.custom" as never, ctx, scope))).toEqual(Object.keys(ctx))
  })
})
