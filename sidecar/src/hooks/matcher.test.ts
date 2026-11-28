import { test } from "node:test"
import assert from "node:assert/strict"
import { resolveAgentIdentity } from "./agent-hooks.ts"

// The matcher and its conformance table are tested in @cognia/hooks-kernel.

test("resolveAgentIdentity: host identity names the turn the SDK cannot", () => {
  // cognia never launches with `--agent`, so a teammate turn reaches the SDK
  // with no agent_id/agent_type at all — the host has to name it.
  assert.deepEqual(
    resolveAgentIdentity({ tool_name: "Bash" }, { agentKind: "teammate", agentRef: "reviewer" }),
    { agent_kind: "teammate", agent_ref: "reviewer" }
  )
  // No host identity and no SDK identity → no fields at all, so a narrowed
  // hook cannot match an unidentified turn.
  assert.deepEqual(resolveAgentIdentity({ tool_name: "Bash" }, {}), {})
})

test("resolveAgentIdentity: an SDK Task subagent wins over the host identity", () => {
  // A Task subagent spawned inside a teammate turn is a subagent, not a
  // teammate — otherwise `agents: "teammate"` would leak into its tool calls.
  assert.deepEqual(
    resolveAgentIdentity(
      { agent_id: "ag_1", agent_type: "explore" },
      { agentKind: "teammate", agentRef: "reviewer" }
    ),
    { agent_kind: "subagent", agent_ref: "explore" }
  )
})
