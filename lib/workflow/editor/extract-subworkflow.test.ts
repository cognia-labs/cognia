import type {
  VisualWorkflow,
  WorkflowEdge,
  WorkflowNode,
} from "@cognia/plugin-contract/types/workflow/visual"
import { collectWorkflowPublishProblems } from "@/lib/workflow/publish/publish-validation"
import { extractSubworkflow, type SubworkflowExtraction } from "./extract-subworkflow"

const node = (
  id: string,
  type: string,
  params: Record<string, unknown> = {},
  rest: Partial<WorkflowNode> = {}
) =>
  ({
    id,
    type,
    typeVersion: ["flow.branch", "flow.loop", "ai.prompt", "annotation.group"].includes(type)
      ? 2
      : 1,
    position: { x: 0, y: 0 },
    data: { label: id, params },
    ...rest,
  }) as WorkflowNode
const text = (id: string, template: string, rest?: Partial<WorkflowNode>) =>
  node(id, "data.template", { template }, rest)
const start = node("start", "trigger.manual")
const edge = (source: string, target: string, sourceHandle?: string): WorkflowEdge => ({
  id: `${source}-${target}-${sourceHandle ?? ""}`,
  source,
  target,
  ...(sourceHandle ? { sourceHandle } : {}),
})
const workflow = (
  nodes: WorkflowNode[],
  edges: WorkflowEdge[],
  rest: Partial<VisualWorkflow> = {}
): VisualWorkflow => ({
  id: "wf_parent",
  schemaVersion: 2,
  name: "Parent",
  createdAt: 1,
  updatedAt: 1,
  nodes,
  edges,
  settings: {
    errorPolicy: "stop",
    timeoutMs: 1000,
    concurrency: 1,
    retryDefaults: { attempts: 1, backoff: "fixed", baseMs: 0 },
  },
  ...rest,
})
const labels = { trigger: "Start", output: "Result" }
const extract = (wf: VisualWorkflow, ...ids: string[]) => extractSubworkflow(wf, ids, labels)

/** The extraction applied: both graphs, checked to be publishable. */
function split(wf: VisualWorkflow, ...ids: string[]) {
  const extraction = extract(wf, ...ids)
  if ("reason" in extraction) throw new Error(`refused: ${JSON.stringify(extraction)}`)
  const child = asWorkflow(extraction)
  const { workflow: parent, callId } = extraction.replaceIn(wf, {
    workflowId: "wf_child",
    label: "Child",
  })
  expect(collectWorkflowPublishProblems(child)).toEqual([])
  expect(collectWorkflowPublishProblems(parent)).toEqual([])
  const params = (graph: VisualWorkflow, id: string) =>
    graph.nodes.find((n) => n.id === id)!.data.params
  const wires = (graph: VisualWorkflow) =>
    graph.edges.map((e) => [e.source, e.target].map((id) => names(graph, callId, id)).join(">"))
  return { child, parent, callId, params, wires }
}
const asWorkflow = ({ child }: SubworkflowExtraction): VisualWorkflow => ({
  ...workflow([], []),
  id: "wf_child",
  ...child,
})
function names(graph: VisualWorkflow, callId: string, id: string): string {
  if (id === callId) return "CALL"
  const found = graph.nodes.find((n) => n.id === id)!
  return found.type === "trigger.manual" && id !== "start"
    ? "TRIGGER"
    : found.data.label === labels.output
      ? "OUTPUT"
      : id
}

describe("extractSubworkflow", () => {
  it("passes values in and out by reference, whatever the steps are called", () => {
    const wf = workflow(
      [
        start,
        text("a", "{{ $trigger.payload.text }}"),
        text("b", "Hi {{ $node['a'].text }} ({{ $trigger.payload.text }}, {{ $vars.TONE }})"),
        text("c", "{{ $node['b'] }}!"),
        text("d", "{{ $node['c'].length }} {{ $nodes['b'][0].x }} {{ $node['a'] }}"),
      ],
      [edge("start", "a"), edge("a", "b"), edge("b", "c"), edge("c", "d")],
      { variables: { TONE: "warm" }, pinData: { a: 1, b: 2 } }
    )
    const { child, parent, params, wires, callId } = split(wf, "b", "c")

    expect(params(child, "b").template).toBe(
      "Hi {{ $trigger.payload.input.text }} ({{ $trigger.payload.input.text_2 }}, {{ $vars.TONE }})"
    )
    expect(params(child, "c").template).toBe("{{ $node['b'] }}!")
    expect(child.variables).toEqual({ TONE: "warm" })
    expect(params(parent, callId)).toEqual({
      workflowId: "wf_child",
      input: { text: "{{ $node['a'].text }}", text_2: "{{ $trigger.payload.text }}" },
    })

    const output = child.nodes.find((n) => n.type === "io.output")!
    expect(output.data.params.value).toEqual({ b: "{{ $node['b'] }}", c: "{{ $node['c'] }}" })
    expect(params(parent, "d").template).toBe(
      `{{ $node['${callId}'].output.value.c.length }} ` +
        `{{ $nodes['${callId}'].output.value.b[0].x }} {{ $node['a'] }}`
    )
    expect(wires(child)).toEqual(["TRIGGER>b", "b>c", "b>OUTPUT", "c>OUTPUT"])
    expect(wires(parent)).toEqual(["start>a", "a>CALL", "CALL>d"])
    expect(child.pinData).toEqual({ b: 2 })
    expect(parent.pinData).toEqual({ a: 1 })
  })

  it("takes a loop with everything in it (U06)", () => {
    const wf = workflow(
      [
        start,
        text("list", "x"),
        node("loop", "flow.loop", { mode: "forEach", source: "{{ $node['list'] }}" }),
        text("body", "{{ $item.name }} of {{ $node['list'] }}", { parentId: "loop" }),
        text("then", "{{ $node['body'] }}", { parentId: "loop" }),
      ],
      [edge("start", "list"), edge("list", "loop"), edge("body", "then")]
    )
    const { child, parent, params, wires } = split(wf, "loop")
    expect(child.nodes.map((n) => [n.id, n.parentId])).toEqual([
      [expect.any(String), undefined],
      ["loop", undefined],
      ["body", "loop"],
      ["then", "loop"],
    ])
    expect(params(child, "loop").source).toBe("{{ $trigger.payload.input.list }}")
    expect(params(child, "body").template).toBe(
      "{{ $item.name }} of {{ $trigger.payload.input.list }}"
    )
    expect(params(child, "then").template).toBe("{{ $node['body'] }}")
    expect(parent.nodes.map((n) => n.type)).toEqual([
      "trigger.manual",
      "data.template",
      "flow.subworkflow",
    ])
    expect(wires(child)).toEqual(["TRIGGER>loop", "body>then"])
  })

  it("hands a loop's item to steps taken out of its body", () => {
    const wf = workflow(
      [
        start,
        node("loop", "flow.loop", { mode: "times", times: 2 }, { position: { x: 100, y: 100 } }),
        text("a", "{{ $item.id }}{{ $loop.index }}{{ $static.sum }}", {
          parentId: "loop",
          position: { x: 10, y: 20 },
        }),
        text("b", "{{ $node['a'] }}", { parentId: "loop", position: { x: 30, y: 40 } }),
      ],
      [edge("start", "loop"), edge("a", "b")]
    )
    const { child, parent, params, callId } = split(wf, "a")
    expect(params(child, "a").template).toBe(
      "{{ $trigger.payload.input.id }}{{ $trigger.payload.input.index }}{{ $trigger.payload.input.sum }}"
    )
    // Out of the loop it stands where the loop held it; the call is held by the loop.
    expect(child.nodes.find((n) => n.id === "a")).toMatchObject({ position: { x: 110, y: 120 } })
    expect(child.nodes.find((n) => n.id === "a")).not.toHaveProperty("parentId")
    expect(parent.nodes.find((n) => n.id === callId)).toMatchObject({
      parentId: "loop",
      position: { x: 10, y: 20 },
    })
  })

  it("leaves a param that is evaluated per list item its own item", () => {
    const wf = workflow(
      [
        start,
        text("limit", "3"),
        text("list", "[]"),
        node("map", "data.transform", {
          operation: "filter",
          expression: "{{ $item.n }}-{{ $node['limit'] }}",
        }),
        node("bare", "data.transform", { operation: "map", expression: "$node['limit'].max" }),
      ],
      [edge("start", "limit"), edge("limit", "list"), edge("list", "map"), edge("map", "bare")]
    )
    const { child, params } = split(wf, "list", "map", "bare")
    expect(params(child, "map").expression).toBe("{{ $item.n }}-{{ $trigger.payload.input.limit }}")
    expect(params(child, "bare").expression).toBe("$trigger.payload.input.max")
  })

  it("keeps triggers, outputs and the failure path in the parent", () => {
    const wf = workflow(
      [
        start,
        text("a", "x"),
        node("out", "io.output"),
        node("catch", "flow.catch"),
        text("tell", "{{ $trigger.payload }}"),
      ],
      [edge("start", "a"), edge("a", "out"), edge("catch", "tell")]
    )
    const { child, parent, params, wires, callId } = split(wf, "start", "a", "out")
    expect(child.nodes.map((n) => n.type)).toEqual(["trigger.manual", "data.template", "io.output"])
    // Without a value it answered with the step before it, which is now the call.
    expect(params(parent, "out").value).toBe(`{{ $node['${callId}'].output.value.a }}`)
    expect(wires(parent)).toEqual(["catch>tell", "start>CALL", "CALL>out"])
    expect(extract(wf, "start", "out", "catch")).toEqual({ reason: "empty" })
  })

  it("answers with what ran when an extracted branch meets again outside", () => {
    const wf = workflow(
      [
        start,
        node("if", "flow.branch", {
          conditions: {
            combinator: "all",
            conditions: [{ left: "1", operator: "eq", right: "1" }],
          },
        }),
        text("yes", "y"),
        text("no", "n"),
        text("end", "{{ $node['yes'] }}{{ $node['no'] }}"),
      ],
      [
        edge("start", "if"),
        edge("if", "yes", "true"),
        edge("if", "no", "false"),
        edge("yes", "end"),
        edge("no", "end"),
      ]
    )
    const { child, parent, wires } = split(wf, "if", "yes", "no")
    expect(wires(child)).toEqual(["TRIGGER>if", "if>yes", "if>no", "yes>OUTPUT", "no>OUTPUT"])
    expect(wires(parent)).toEqual(["start>CALL", "CALL>end"])
  })

  it("keeps the route that led to the selection", () => {
    const wf = workflow(
      [
        start,
        node("sort", "ai.classify", {
          input: "x",
          labelsRaw: "bug, idea",
          labels: ["bug", "idea"],
        }),
        text("bug", "b"),
      ],
      [edge("start", "sort"), { ...edge("sort", "bug"), label: "bug" }]
    )
    const { parent, callId } = split(wf, "bug")
    expect(parent.edges.find((e) => e.target === callId)).toMatchObject({
      source: "sort",
      label: "bug",
    })
  })

  it("moves a selected group and frees steps of one that stays", () => {
    const at = (x: number, y: number) => ({ position: { x, y } })
    const wf = workflow(
      [
        start,
        node("frame", "annotation.group", {}, at(100, 100)),
        text("a", "a", { parentId: "frame", ...at(10, 10) }),
        text("b", "b", { parentId: "frame", ...at(50, 10) }),
      ],
      [edge("start", "a"), edge("a", "b")]
    )
    expect(
      split(wf, "frame")
        .child.nodes.map((n) => [n.id, n.parentId])
        .slice(1)
    ).toEqual([
      ["frame", undefined],
      ["a", "frame"],
      ["b", "frame"],
    ])
    const { child, parent, callId } = split(wf, "b")
    expect(child.nodes[1]).toMatchObject({ id: "b", position: { x: 150, y: 110 } })
    expect(parent.nodes.find((n) => n.id === callId)).toMatchObject({
      parentId: "frame",
      position: { x: 50, y: 10 },
    })
  })

  it("carries the credentials its steps use and no others", () => {
    const [used, other] = ["wfcred_used_0123456789ab", "wfcred_other_0123456789ab"]
    const wf = workflow(
      [
        start,
        node(
          "a",
          "data.template",
          { template: "x" },
          {
            data: { label: "a", params: { template: "x" }, credentialRefs: { apiKey: used } },
          }
        ),
      ],
      [edge("start", "a")],
      { credentials: { [used]: { id: used, name: "Used" }, [other]: { id: other, name: "Other" } } }
    )
    expect(split(wf, "a").child.credentials).toEqual({
      [used]: { id: used, name: "Used" },
    })
  })

  describe("refuses a selection one call cannot stand for", () => {
    const branch = node("if", "flow.branch", {
      conditions: { combinator: "all", conditions: [{ left: "1", operator: "eq", right: "1" }] },
    })
    const chain = (...ids: string[]) => ids.slice(1).map((id, i) => edge(ids[i], id))

    it("when a step between the selected ones is left out", () => {
      const wf = workflow(
        [start, text("a", "a"), text("b", "b"), text("c", "c")],
        chain("start", "a", "b", "c")
      )
      expect(extract(wf, "a", "c")).toEqual({ reason: "between", stepId: "b" })
    })

    it("when its ways in belong to different routes", () => {
      const wf = workflow(
        [start, branch, text("a", "a"), text("b", "b")],
        [edge("start", "if"), edge("if", "a", "true"), edge("if", "b", "false")]
      )
      expect(extract(wf, "a", "b")).toEqual({ reason: "entry", stepId: "b" })
    })

    it("when two triggers start different parts of it", () => {
      const wf = workflow(
        [
          start,
          node("cron", "trigger.cron", { cron: "0 * * * *" }),
          text("a", "a"),
          text("b", "b"),
        ],
        [edge("start", "a"), edge("cron", "b")]
      )
      expect(extract(wf, "a", "b")).toEqual({ reason: "entry", stepId: "b" })
    })

    it("when only some of its routes lead on", () => {
      const wf = workflow(
        [start, branch, text("a", "a"), text("after", "x")],
        [edge("start", "if"), edge("if", "a", "true"), edge("a", "after")]
      )
      expect(extract(wf, "if", "a")).toEqual({ reason: "exit", stepId: "a" })
      expect(extract(wf, "a")).not.toHaveProperty("reason")
    })

    it("when a step works on whatever came before it, on either side", () => {
      const wf = workflow(
        [
          start,
          text("a", "a"),
          node("sum", "data.aggregate", { operation: "collect" }),
          text("b", "b"),
        ],
        chain("start", "a", "sum", "b")
      )
      expect(extract(wf, "sum")).toEqual({ reason: "previous", stepId: "sum" })
      expect(extract(wf, "a")).toEqual({ reason: "previous", stepId: "sum" })
      expect(extract(wf, "a", "sum")).not.toHaveProperty("reason")
    })

    it("when a script reads the event or the steps before it", () => {
      const code = (source: string) => node("js", "data.code", { code: source })
      const wf = (source: string) => workflow([start, code(source)], [edge("start", "js")])
      expect(extract(wf("return trigger.payload"), "js")).toEqual({
        reason: "trigger",
        stepId: "js",
      })
      expect(extract(wf("return upstream"), "js")).toEqual({ reason: "previous", stepId: "js" })
      expect(extract(wf("return 1"), "js")).not.toHaveProperty("reason")
    })

    it("when it spans loops, or controls the loop around it", () => {
      const wf = workflow(
        [
          start,
          node("loop", "flow.loop", { mode: "times", times: 2 }),
          text("in", "x", { parentId: "loop" }),
          node("stop", "flow.break", {}, { parentId: "loop" }),
          text("out", "x"),
        ],
        [edge("start", "loop"), edge("loop", "out")]
      )
      expect(extract(wf, "in", "out")).toEqual({ reason: "loops" })
      expect(extract(wf, "stop")).toEqual({ reason: "loopControl", stepId: "stop" })
      expect(extract(wf, "loop")).not.toHaveProperty("reason")
    })
  })
})
