// Contract checks for the ADR-0045 plan-authoring tools. The tools do no work
// in the sidecar (the renderer owns the plan row), so what matters here is that
// the statuses they describe stay in step with `types/agent/plan.ts` and that
// the model is told a rejected plan is closed.

import { z } from "zod"
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import path from "node:path"

import {
  PLAN_STEP_KINDS,
  PLAN_STATUSES,
  PLAN_STEP_STATUSES,
  TERMINAL_PLAN_STATUSES,
  createPlanTools,
} from "./plan-tools.ts"

const here = path.dirname(fileURLToPath(import.meta.url))
const planTypes = readFileSync(
  path.join(here, "../../../../../packages/plugin-contract/src/types/agent/plan.ts"),
  "utf8"
)

/** String literals of one `export type X = | "a" | "b"` union in plan.ts. */
function unionMembers(typeName: string): string[] {
  const match = planTypes.match(new RegExp(`export type ${typeName} =([^;]*?)\\n\\n`, "s"))
  assert.ok(match, `${typeName} not found in types/agent/plan.ts`)
  return [...match[1]!.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]!)
}

test("PLAN_STATUSES mirrors the PlanStatus union, rejected included", () => {
  assert.deepEqual([...PLAN_STATUSES].sort(), unionMembers("PlanStatus").sort())
  assert.ok(PLAN_STATUSES.includes("rejected"))
})

test("the executor owns waiting, the model may report every other step status", () => {
  assert.deepEqual([...PLAN_STEP_STATUSES, "waiting"].sort(), unionMembers("PlanStepStatus").sort())
  const [, update] = createPlanTools()
  assert.equal(
    z.object(update!.inputSchema).safeParse({ stepUpdates: [{ step: 0, status: "waiting" }] })
      .success,
    false
  )
})

test("terminal statuses are a subset and include rejected", () => {
  for (const status of TERMINAL_PLAN_STATUSES) assert.ok(PLAN_STATUSES.includes(status))
  assert.deepEqual([...TERMINAL_PLAN_STATUSES].sort(), [
    "cancelled",
    "completed",
    "failed",
    "rejected",
  ])
})

test("the tool descriptions tell the model a rejected plan is closed", () => {
  const [create, update] = createPlanTools()
  assert.ok(create && update)
  assert.match(create.description, /reject/i)
  assert.match(create.description, /create a new plan/i)
  assert.match(update.description, /rejected or cancelled/i)
})

test("plan tools preserve each executable step through their wire schemas", () => {
  const payloads = {
    agent_turn: { prompt: "do this" },
    teammate_dispatch: { teamId: "team", teammateId: "member", spawnPrompt: "hello" },
    tool_call: { toolName: "read", input: { file: "a" } },
    mcp_tool_call: { serverId: "server", toolName: "lookup", input: { query: "hi" } },
    sub_workflow: { workflowId: "wf", triggerPayload: { args: [1, 2] } },
    approval_gate: { prompt: "ok?" },
    editor_review: {
      path: "draft.ts",
      content: "",
      title: "proposal",
      root: "project",
      prompt: "review",
    },
  }
  assert.deepEqual([...PLAN_STEP_KINDS].sort(), unionMembers("PlanStepKind").sort())
  for (const tool of createPlanTools()) {
    const schema = z.object(tool.inputSchema)
    assert.ok(JSON.stringify(z.toJSONSchema(schema)).includes("serverId"))
    for (const [kind, params] of Object.entries(payloads)) {
      const input = { title: "test", steps: [{ title: "step", kind, params }] }
      assert.deepEqual(schema.parse(input), input)
      if (kind !== "agent_turn" && kind !== "approval_gate")
        assert.equal(
          schema.safeParse({ title: "test", steps: [{ title: "step", kind, params: {} }] }).success,
          false
        )
    }
  }
})

test("a plan without a persistence host reports only receipt", async () => {
  const [, update] = createPlanTools()
  const result = await update!.handler({ planId: "missing", title: "rename" })
  assert.match(JSON.stringify(result), /persisted.*false/)
  assert.doesNotMatch(JSON.stringify(result), /updated.*true/)
})
