import type { WorkflowNode } from "@cognia/plugin-contract/types/workflow/visual"
import { derivePublishedInterface } from "./published-interface"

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
