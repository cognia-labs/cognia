import type { VisualWorkflow } from "@cognia/plugin-contract/types/workflow/visual"
import {
  knowledgeBasesOfStep,
  readsKnowledgeBase,
  withoutKnowledgeBase,
} from "./workflow-knowledge-bases"

const step = (id: string, params: Record<string, unknown>) => ({
  id,
  type: "retrieval.search" as const,
  typeVersion: 1,
  position: { x: 0, y: 0 },
  data: { label: id, params },
})
const workflow = {
  nodes: [
    step("search", {
      query: "q",
      knowledgeBaseIds: ["kb_a", "kb_b", "{{ $vars.kb }}"],
      revisionBindings: { kb_a: "g1", kb_b: "g2" },
    }),
    step("plain", { query: "q" }),
  ],
} as unknown as VisualWorkflow

it("reads what the steps name, and no expression", () => {
  expect(workflow.nodes.map(knowledgeBasesOfStep)).toEqual([["kb_a", "kb_b"], []])
  expect(readsKnowledgeBase(workflow, "kb_b")).toBe(true)
  expect(readsKnowledgeBase(workflow, "kb_c")).toBe(false)
})

it("takes one away with the revision pinned for it, and leaves every other step alone", () => {
  const [search, plain] = withoutKnowledgeBase(workflow, "kb_a")
  expect(search.data.params).toEqual({
    query: "q",
    knowledgeBaseIds: ["kb_b", "{{ $vars.kb }}"],
    revisionBindings: { kb_b: "g2" },
  })
  expect(plain).toBe(workflow.nodes[1])
  expect(withoutKnowledgeBase({ ...workflow, nodes: [search] }, "kb_b")[0].data.params).toEqual({
    query: "q",
    knowledgeBaseIds: ["{{ $vars.kb }}"],
  })
})
