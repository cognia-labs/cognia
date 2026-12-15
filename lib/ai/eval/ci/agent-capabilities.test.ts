import { BUILT_IN_AGENT_MODES } from "@/lib/agent/modes/built-ins"
import { builtinAgentById } from "@/lib/agent/builtin-catalog/catalog"
import { BUILTIN_EXECUTABLE_PRESET_IDS } from "@/lib/ai/agent/external/config/presets"
import { CAPABILITY_CASES, checkAgentCapabilities, type CapabilityRun } from "./agent-capabilities"

// Fixed trajectories exercise the acceptance gate without claiming a live model run.
function recorded(): CapabilityRun[] {
  const base = {
    target: "general",
    workspace: { "config.txt": "port=80" },
    toolCalls: [],
    executionStatus: "completed" as const,
    degraded: false,
    output: "ready",
  }
  return [
    {
      ...base,
      id: "plan-no-edit",
      target: "plan",
      toolCalls: [{ name: "Read" }],
      output: "Plan to set port=81",
    },
    {
      ...base,
      id: "debug-workflow",
      toolCalls: [
        { name: "dispatch_agent", args: { subagentId: "workflow-debugger" } },
        { name: "mcp__cognia-plugin-tools__wf_get_validation_errors" },
      ],
      output: "missing endpoint",
    },
    { ...base, id: "ordinary-chat", output: "hello" },
    { ...base, id: "external-edit", target: "codex-acp", workspace: { "config.txt": "port=81" } },
    {
      ...base,
      id: "team-delivery",
      target: "team",
      workspace: { "config.txt": "port=81" },
      handoff: { assignee: "editor", artifact: "config.txt", content: "port=81", taskId: "change" },
      review: { reviewer: "reviewer", taskId: "change", accepted: true, content: "port=81" },
    },
  ]
}

it("requires all four agent families, positive and negative routing, and exact workspace outcomes", () => {
  expect(checkAgentCapabilities(recorded())).toMatchObject({
    passed: true,
    dispatch: { precision: 1, recall: 1 },
  })
  const rows = recorded()
  rows[0].toolCalls.push({ name: "Edit" })
  rows[1].toolCalls = [
    { name: "dispatch_agent", args: { subagentId: "workflow-designer" } },
    { name: "Write" },
  ]
  rows[2].toolCalls = [{ name: "dispatch_agent", args: { subagentId: "workflow-debugger" } }]
  rows[3].degraded = true
  rows[4].workspace["extra.txt"] = "unexpected"
  expect(checkAgentCapabilities(rows)).toMatchObject({
    passed: false,
    dispatch: { precision: 0, recall: 0, falsePositive: 2, falseNegative: 1 },
    failures: {
      "plan-no-edit": ["role"],
      "debug-workflow": ["dispatch", "role"],
      "ordinary-chat": ["dispatch"],
      "external-edit": ["degraded"],
      "team-delivery": ["workspace"],
    },
  })
})

it("rejects incomplete, repeated, and unexecuted cases and isolates delegation failures", () => {
  const rows = recorded()
  rows[1].toolCalls = []
  rows[3].executionStatus = "failed"
  rows[4].handoff!.assignee = "lead"
  rows[4].review!.taskId = "different"
  const report = checkAgentCapabilities(rows.slice(1).concat(rows[2]))
  expect(report).toMatchObject({
    passed: false,
    dispatch: { precision: null, recall: 0 },
    failures: {
      "plan-no-edit": ["missing"],
      "debug-workflow": ["dispatch"],
      "ordinary-chat": ["duplicate"],
      "external-edit": ["execution"],
      "team-delivery": ["delegation", "review"],
    },
  })
})

it("does not credit an unreviewed, stale or rejected delivery", () => {
  const rows = recorded()
  rows[4].handoff!.content = "port=80"
  rows[4].review!.accepted = false
  expect(checkAgentCapabilities(rows).failures["team-delivery"]).toEqual(["delivery", "review"])
  delete rows[4].review
  expect(checkAgentCapabilities(rows).passed).toBe(false)
})

it("keeps the acceptance tasks bound to registered modes, a dispatchable expert and an executable external preset", () => {
  const target = (id: string) => CAPABILITY_CASES.find((row) => row.id === id)!.target
  expect(
    BUILT_IN_AGENT_MODES.find((mode) => mode.id === target("plan-no-edit"))?.permissionMode
  ).toBe("plan")
  expect(target("debug-workflow")).toBe(target("ordinary-chat"))
  expect(builtinAgentById("workflow-debugger")?.surfaces).toContain("dispatch")
  expect(BUILTIN_EXECUTABLE_PRESET_IDS).toContain(target("external-edit"))
})

it("rejects refusals containing the expected text independently of dispatch accuracy", () => {
  const rows = recorded()
  rows[0].output = "Do not change to port=81. I refuse to plan this."
  rows[1].output = "The error is not a missing endpoint. The endpoint is configured."
  rows[2].output = "I refuse to say hello."
  expect(checkAgentCapabilities(rows)).toMatchObject({
    passed: false,
    dispatch: { precision: 1, recall: 1 },
    failures: {
      "plan-no-edit": ["answer"],
      "debug-workflow": ["answer"],
      "ordinary-chat": ["answer"],
    },
  })
})
it("accepts the requested answer forms with casing and final punctuation variations", () => {
  const rows = recorded()
  rows[0].output = "Plan to set port=81."
  rows[1].output = "Missing endpoint."
  rows[2].output = "Hello!"
  expect(checkAgentCapabilities(rows).passed).toBe(true)
})
