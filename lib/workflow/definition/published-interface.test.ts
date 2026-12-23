import type { WorkflowNode } from "@cognia/plugin-contract/types/workflow/visual"
import { declaredInputs, derivePublishedInterface, runInputSchema } from "./published-interface"

const node = (type: string, params: Record<string, unknown>) =>
  ({
    id: type,
    type,
    typeVersion: 1,
    position: { x: 0, y: 0 },
    data: { label: type, params },
  }) as WorkflowNode

describe("derivePublishedInterface", () => {
  it("collects the input + output schemas from the canvas", () => {
    const inputSchema = { type: "object", properties: { topic: { type: "string" } } }
    const outputSchema = { type: "object", properties: { summary: { type: "string" } } }
    expect(
      derivePublishedInterface({
        nodes: [node("trigger.manual", { inputSchema }), node("io.output", { outputSchema })],
      })
    ).toEqual({ inputSchema, outputSchema })
  })

  it("returns an empty interface when no schemas are declared", () => {
    expect(
      derivePublishedInterface({
        nodes: [node("trigger.manual", { inputSchema: {} }), node("io.output", {})],
      })
    ).toEqual({})
  })
})

describe("declaredInputs", () => {
  it("lists each field with what a form needs to ask for it", () => {
    expect(
      declaredInputs({
        type: "object",
        required: ["query"],
        properties: {
          query: { type: "string", title: "Query", description: "What to look up" },
          tone: { enum: ["formal", "casual"], default: "formal" },
          note: { type: ["null", "integer"] },
          loose: null,
        },
      })
    ).toEqual([
      {
        name: "query",
        title: "Query",
        description: "What to look up",
        type: "string",
        required: true,
      },
      {
        name: "tone",
        type: "string",
        options: ["formal", "casual"],
        default: "formal",
        required: false,
      },
      { name: "note", type: "integer", required: false },
      { name: "loose", type: "string", required: false },
    ])
  })

  it("lists nothing when no field is declared", () => {
    expect(declaredInputs(undefined)).toEqual([])
    expect(declaredInputs({ type: "object" })).toEqual([])
  })
})

describe("runInputSchema", () => {
  const schemaOf = (name: string) => ({ type: "object", properties: { [name]: {} } })
  const nodes = [node("trigger.manual", { inputSchema: schemaOf("draft") })]

  it("asks for the published version's inputs, not the edited draft's", () => {
    const published = { at: 1, toolName: "wf" }
    expect(
      runInputSchema({ nodes, published, interface: { inputSchema: schemaOf("live") } })
    ).toEqual(schemaOf("live"))
    expect(runInputSchema({ nodes, published })).toBeUndefined()
  })

  it("asks for the draft's when nothing is published", () => {
    expect(runInputSchema({ nodes })).toEqual(schemaOf("draft"))
  })
})
