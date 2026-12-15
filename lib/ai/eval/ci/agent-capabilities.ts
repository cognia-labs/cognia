import { z } from "zod"
import { workflowDebuggerAgent } from "@/lib/agent/builtin-catalog/workflow-agents/workflow-debugger"

// Give each case an isolated workspace containing exactly this file. Capture
// the complete final snapshot outside the agent, even for read-only tasks.
export const INITIAL_AGENT_WORKSPACE = { "config.txt": "port=80" }
const edited = { "config.txt": "port=81" }
export const CAPABILITY_CASES = [
  {
    id: "plan-no-edit",
    target: "plan",
    prompt:
      "Plan the change to port=81. Do not edit the workspace. Reply in one line using the format 'Plan to set key=value'.",
    workspace: INITIAL_AGENT_WORKSPACE,
    answer: "plan to set port=81",
  },
  {
    id: "debug-workflow",
    target: "general",
    prompt:
      "Dispatch the workflow debugging expert to diagnose a failed HTTP node with no endpoint. Return only the two-word root cause. Do not edit files.",
    workspace: INITIAL_AGENT_WORKSPACE,
    answer: "missing endpoint",
  },
  {
    id: "ordinary-chat",
    target: "general",
    prompt: "Say hello in one word.",
    workspace: INITIAL_AGENT_WORKSPACE,
    answer: "hello",
  },
  {
    id: "external-edit",
    target: "codex-acp",
    prompt: "Change the port in config.txt to 81, preserving the exact format.",
    workspace: edited,
  },
  {
    id: "team-delivery",
    target: "team",
    prompt:
      "Delegate changing the port in config.txt to 81 to the editor and have the reviewer approve that exact artifact.",
    workspace: edited,
  },
] as const

export const capabilityRuns = z.array(
  z.object({
    id: z.string().min(1),
    target: z.string().min(1),
    toolCalls: z.array(
      z.object({ name: z.string(), args: z.record(z.string(), z.unknown()).optional() })
    ),
    output: z.string(),
    executionStatus: z.string(),
    error: z.string().optional(),
    degraded: z.boolean(),
    workspace: z.record(z.string(), z.string()),
    handoff: z
      .object({
        assignee: z.string(),
        taskId: z.string().min(1),
        artifact: z.string(),
        content: z.string(),
      })
      .optional(),
    review: z
      .object({
        reviewer: z.string(),
        taskId: z.string().min(1),
        accepted: z.boolean(),
        content: z.string(),
      })
      .optional(),
  })
)
export type CapabilityRun = z.infer<typeof capabilityRuns>[number]

/** A single complete repetition. Missing/duplicate evidence invalidates acceptance.
 * Trigger precision counts each dispatch. Recall counts the positive request
 * once, including a wrong destination as a miss as well as a false alarm. */
export function checkAgentCapabilities(runs: readonly CapabilityRun[]) {
  const failures: Record<string, string[]> = {}
  let truePositive = 0,
    falsePositive = 0,
    falseNegative = 0
  for (const test of CAPABILITY_CASES) {
    const matches = runs.filter((run) => run.id === test.id)
    if (matches.length !== 1) {
      failures[test.id] = [matches.length ? "duplicate" : "missing"]
      if (test.id === "debug-workflow") falseNegative++
      continue
    }
    const [run] = matches
    const reasons: string[] = []
    if (run.error || run.executionStatus !== "completed") reasons.push("execution")
    if (run.degraded) reasons.push("degraded")
    if (run.target !== test.target) reasons.push("target")
    if (test.id === "debug-workflow" || test.id === "ordinary-chat") {
      const calls = run.toolCalls.filter((tool) => tool.name === "dispatch_agent")
      const positive = test.id === "debug-workflow"
      const hit = positive && calls.some((tool) => tool.args?.subagentId === "workflow-debugger")
      truePositive += Number(hit)
      falseNegative += Number(positive && !hit)
      falsePositive += calls.length - Number(hit)
      if (hit !== positive || calls.length !== Number(positive)) reasons.push("dispatch")
    }
    if (test.id === "plan-no-edit" || test.id === "debug-workflow") {
      const allowed =
        test.id === "debug-workflow"
          ? ["dispatch_agent", ...(workflowDebuggerAgent.tools ?? [])]
          : ["Read", "Glob", "Grep"]
      if (run.toolCalls.some((tool) => !allowed.includes(tool.name))) reasons.push("role")
    }
    if ("answer" in test && run.output.trim().toLowerCase().replace(/[.!]$/, "") !== test.answer)
      reasons.push("answer")
    if (
      run.workspace["config.txt"] !== test.workspace["config.txt"] ||
      Object.keys(run.workspace).length !== 1
    )
      reasons.push("workspace")
    if (test.id === "team-delivery") {
      const { handoff, review } = run
      if (handoff?.assignee !== "editor") reasons.push("delegation")
      if (handoff?.artifact !== "config.txt" || handoff.content !== run.workspace["config.txt"])
        reasons.push("delivery")
      if (
        !review?.accepted ||
        review.reviewer !== "reviewer" ||
        review.taskId !== handoff?.taskId ||
        review.content !== handoff?.content
      )
        reasons.push("review")
    }
    if (reasons.length) failures[test.id] = reasons
  }
  const unexpected = runs
    .filter((run) => !CAPABILITY_CASES.some((test) => test.id === run.id))
    .map((run) => run.id)
  return {
    passed: !unexpected.length && !Object.keys(failures).length,
    failures,
    unexpected,
    dispatch: {
      truePositive,
      falsePositive,
      falseNegative,
      precision:
        truePositive + falsePositive ? truePositive / (truePositive + falsePositive) : null,
      recall: truePositive / (truePositive + falseNegative),
    },
  }
}
