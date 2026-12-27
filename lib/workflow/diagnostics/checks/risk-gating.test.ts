import { checkRiskGating } from "./risk-gating"
import type { VisualWorkflow } from "@cognia/plugin-contract/types/workflow/visual"

type Step = [id: string, type: string, extra?: { parentId?: string; disabled?: boolean }]

/** Steps joined by `edges`, or one after the other when none are given. */
function wf(
  steps: Step[],
  {
    riskGating,
    edges = steps.slice(1).map(([id], i): [string, string] => [steps[i][0], id]),
  }: { riskGating?: boolean; edges?: [string, string][] } = {}
) {
  return {
    nodes: steps.map(([id, type, extra]) => ({
      id,
      type,
      parentId: extra?.parentId,
      typeVersion: 1,
      position: { x: 0, y: 0 },
      data: { label: `Step ${id}`, params: {}, disabled: extra?.disabled },
    })),
    edges: edges.map(([source, target]) => ({ id: `${source}-${target}`, source, target })),
    settings: { riskGating },
  } as unknown as VisualWorkflow
}

const named = (workflow: VisualWorkflow) => checkRiskGating(workflow).map((it) => it.nodeId)

const cron: Step = ["t", "trigger.cron"]
const shell: Step = ["sh", "action.system.terminal"]
const send: Step = ["send", "action.connector.send"]
const approval: Step = ["ok", "action.approval.request"]

describe("checkRiskGating", () => {
  it("names every risky step of a workflow that starts on its own and never decided", () => {
    expect(checkRiskGating(wf([cron, shell, ["note", "ai.prompt"], send]))).toEqual(
      ["sh", "send"].map((nodeId) =>
        expect.objectContaining({ severity: "warning", code: "riskyStepUnasked", nodeId })
      )
    )
  })

  it.each([true, false])("says nothing once the workflow decided (%p)", (riskGating) => {
    expect(named(wf([cron, shell], { riskGating }))).toEqual([])
  })

  it("says nothing when a person starts it, or nothing risky runs", () => {
    expect(named(wf([["t", "trigger.manual"], shell]))).toEqual([])
    expect(named(wf([shell]))).toEqual([])
    expect(named(wf([cron, ["ai", "ai.prompt"]]))).toEqual([])
    expect(named(wf([cron, ["sh", "action.system.terminal", { disabled: true }]]))).toEqual([])
    expect(named(wf([["t", "trigger.cron", { disabled: true }], shell]))).toEqual([])
  })

  it("only counts the steps an unattended start leads to", () => {
    const steps: Step[] = [["by-hand", "trigger.manual"], cron, shell, send]
    const edges: [string, string][] = [
      ["by-hand", "sh"],
      ["t", "send"],
    ]
    expect(named(wf(steps, { edges }))).toEqual(["send"])
  })

  it("leaves out a step behind an approval, but not one beside it", () => {
    expect(named(wf([cron, approval, shell]))).toEqual([])
    const beside: [string, string][] = [
      ["t", "ok"],
      ["ok", "sh"],
      ["t", "send"],
    ]
    expect(named(wf([cron, approval, shell, send], { edges: beside }))).toEqual(["send"])
    expect(named(wf([cron, ["ok", "action.approval.request", { disabled: true }], shell]))).toEqual(
      ["sh"]
    )
  })

  it("follows a loop into its body", () => {
    const loop: Step = ["loop", "flow.loop"]
    const inner: Step = ["sh", "action.system.terminal", { parentId: "loop" }]
    const into: [string, string][] = [["t", "loop"]]
    expect(named(wf([cron, loop, inner], { edges: into }))).toEqual(["sh"])
    const gated: [string, string][] = [
      ["t", "ok"],
      ["ok", "loop"],
    ]
    expect(named(wf([cron, approval, loop, inner], { edges: gated }))).toEqual([])
  })
})
