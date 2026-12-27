import type { WorkflowEdge, WorkflowNode } from "@cognia/plugin-contract/types/workflow/visual"
import { webhookAwaitsReply, webhookReplyNodesOf } from "./webhook-reply"

function node(id: string, type: string, over: Partial<WorkflowNode> = {}): WorkflowNode {
  return {
    id,
    type: type as WorkflowNode["type"],
    typeVersion: 1,
    position: { x: 0, y: 0 },
    data: { label: id, params: {} },
    ...over,
  }
}

const off = { data: { label: "off", params: {}, disabled: true } }

function edges(...pairs: Array<[string, string]>): WorkflowEdge[] {
  return pairs.map(([source, target]) => ({ id: `${source}-${target}`, source, target }))
}

describe("webhookAwaitsReply", () => {
  it("is decided per trigger, not per workflow", () => {
    const graph = {
      nodes: [
        node("asks", "trigger.webhook"),
        node("tells", "trigger.webhook"),
        node("step", "ai.prompt"),
        node("reply", "io.webhook.respond"),
      ],
      edges: edges(["asks", "reply"], ["tells", "step"]),
    }
    expect(webhookAwaitsReply(graph, "asks")).toBe(true)
    expect(webhookAwaitsReply(graph, "tells")).toBe(false)
  })

  it("ignores a reply step that is unconnected, disabled, or behind a disabled step", () => {
    const hook = node("hook", "trigger.webhook")
    expect(
      webhookAwaitsReply({ nodes: [hook, node("r", "io.webhook.respond")], edges: [] }, "hook")
    ).toBe(false)
    expect(
      webhookAwaitsReply(
        { nodes: [hook, node("r", "io.webhook.respond", off)], edges: edges(["hook", "r"]) },
        "hook"
      )
    ).toBe(false)
    expect(
      webhookAwaitsReply(
        {
          nodes: [hook, node("mid", "ai.prompt", off), node("r", "io.webhook.respond")],
          edges: edges(["hook", "mid"], ["mid", "r"]),
        },
        "hook"
      )
    ).toBe(false)
  })

  it("finds the enabled reply steps at the end of branches", () => {
    const graph = {
      nodes: [
        node("hook", "trigger.webhook"),
        node("branch", "flow.branch"),
        node("yes", "io.webhook.respond"),
        node("no", "io.webhook.respond"),
        node("elsewhere", "io.webhook.respond"),
      ],
      edges: edges(["hook", "branch"], ["branch", "yes"], ["branch", "no"]),
    }
    expect(webhookReplyNodesOf(graph, "hook").map((reply) => reply.id)).toEqual(["yes", "no"])
  })

  it("follows a run into the body of a loop, along what the body runs", () => {
    const graph = {
      nodes: [
        node("hook", "trigger.webhook"),
        node("loop", "flow.loop"),
        node("first", "ai.prompt", { parentId: "loop" }),
        node("second", "ai.prompt", { parentId: "loop" }),
        node("reply", "io.webhook.respond", { parentId: "loop" }),
      ],
      edges: edges(["hook", "loop"], ["first", "second"], ["second", "reply"]),
    }
    expect(webhookAwaitsReply(graph, "hook")).toBe(true)
    // The body starts at `first`; with it off, nothing leads to the reply.
    const stopped = {
      ...graph,
      nodes: graph.nodes.map((it) => (it.id === "first" ? { ...it, ...off } : it)),
    }
    expect(webhookAwaitsReply(stopped, "hook")).toBe(false)
  })

  it("is false for a trigger that is off, missing or no webhook", () => {
    const reply = node("r", "io.webhook.respond")
    const graph = (trigger: WorkflowNode) => ({ nodes: [trigger, reply], edges: edges(["t", "r"]) })
    expect(webhookAwaitsReply(graph(node("t", "trigger.webhook", off)), "t")).toBe(false)
    expect(webhookAwaitsReply(graph(node("t", "trigger.manual")), "t")).toBe(false)
    expect(webhookAwaitsReply(graph(node("t", "trigger.webhook")), "other")).toBe(false)
  })
})
