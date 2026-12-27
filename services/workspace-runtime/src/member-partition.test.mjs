import assert from "node:assert/strict"
import test from "node:test"
import { authorizeRuntimeOperation, resolveMemberRuntimePartition } from "./member-partition.mjs"
import { AgentSupervisor } from "./supervisor.mjs"

test("refuses rounded generations before deriving a member partition", () => {
  assert.throws(
    () =>
      resolveMemberRuntimePartition({
        baseDir: "/var/lib/cognia-runtime",
        orgId: "org_acme",
        memberId: "usr_a",
        workspaceId: "ws_core",
        sessionGeneration: Number.MAX_SAFE_INTEGER + 1,
      }),
    { code: "invalid_session_generation" }
  )
})

test("isolates two members in the same org and workspace into disjoint profiles, downloads, and bearers", () => {
  const a = resolveMemberRuntimePartition({
    baseDir: "/var/lib/cognia-runtime",
    orgId: "org_acme",
    memberId: "usr_a",
    workspaceId: "ws_core",
    sessionGeneration: 1,
  })
  const b = resolveMemberRuntimePartition({
    baseDir: "/var/lib/cognia-runtime",
    orgId: "org_acme",
    memberId: "usr_b",
    workspaceId: "ws_core",
    sessionGeneration: 1,
  })
  const aNext = resolveMemberRuntimePartition({
    baseDir: "/var/lib/cognia-runtime",
    orgId: "org_acme",
    memberId: "usr_a",
    workspaceId: "ws_core",
    sessionGeneration: 2,
  })

  assert.notEqual(a.partitionKey, b.partitionKey)
  assert.notEqual(a.profileDir, b.profileDir)
  assert.notEqual(a.downloadsDir, b.downloadsDir)
  assert.notEqual(a.bearerToken, b.bearerToken)
  assert.notEqual(a.partitionKey, aNext.partitionKey)
  assert.notEqual(a.profileDir, aNext.profileDir)
})

test("refuses multi-tenant workspace-wide singleton sharing without memberId/sessionGeneration", () => {
  assert.throws(
    () =>
      resolveMemberRuntimePartition({
        baseDir: "/var/lib/cognia-runtime",
        orgId: "org_acme",
        memberId: "",
        workspaceId: "ws_core",
        sessionGeneration: 1,
      }),
    (err) => err.code === "shared_workspace_runtime_forbidden_for_private_run"
  )
})

test("enforces observe/control/agent ticket split, partition binding, and forbids agent.kill-all", () => {
  const keyA = "wrt_aaa_g1"
  const keyB = "wrt_bbb_g1"

  // Observe ticket can view frames, never send input or kill agents
  assert.deepEqual(
    authorizeRuntimeOperation({
      audience: "observe",
      operation: "browser.frame",
      ticketPartitionKey: keyA,
      targetPartitionKey: keyA,
      expiresAtMs: Date.now() + 10_000,
    }),
    { allowed: true }
  )
  assert.deepEqual(
    authorizeRuntimeOperation({
      audience: "observe",
      operation: "browser.input",
      ticketPartitionKey: keyA,
      targetPartitionKey: keyA,
      expiresAtMs: Date.now() + 10_000,
    }),
    { allowed: false, code: "observe_ticket_cannot_mutate_or_control" }
  )

  // Cross-member partition access is rejected
  assert.deepEqual(
    authorizeRuntimeOperation({
      audience: "control",
      operation: "browser.input",
      ticketPartitionKey: keyA,
      targetPartitionKey: keyB,
      expiresAtMs: Date.now() + 10_000,
    }),
    { allowed: false, code: "runtime_partition_mismatch" }
  )

  // agent.kill-all is strictly forbidden for members even on their own partition
  assert.deepEqual(
    authorizeRuntimeOperation({
      audience: "agent",
      operation: "agent.kill-all",
      ticketPartitionKey: keyA,
      targetPartitionKey: keyA,
      expiresAtMs: Date.now() + 10_000,
    }),
    { allowed: false, code: "agent_kill_all_forbidden_in_multi_tenant" }
  )
})

test("multi-tenant AgentSupervisor refuses spawn without partitionTicket and refuses killAll", async () => {
  const supervisor = new AgentSupervisor({
    deploymentMode: "multi-tenant",
    partitionBaseDir: "/tmp/cognia-test-partitions",
  })
  await assert.rejects(
    () =>
      supervisor.spawn({
        id: "run-1",
        command: "node",
        args: ["-v"],
        partition: {
          orgId: "org_acme",
          memberId: "usr_alice",
          workspaceId: "ws_core",
          sessionGeneration: 1,
        },
      }),
    (err) => err.code === "runtime_ticket_required"
  )
  await assert.rejects(
    () => supervisor.killAll(),
    (err) => err.code === "agent_kill_all_forbidden_in_multi_tenant"
  )
  await supervisor.close()
})

test("a matching agent ticket cannot enable local execution on a shared runtime", async (t) => {
  const supervisor = new AgentSupervisor({ deploymentMode: "multi-tenant" })
  t.after(() => supervisor.close())
  const partition = {
    orgId: "org_acme",
    memberId: "usr_alice",
    workspaceId: "ws_core",
    sessionGeneration: 1,
  }
  const { partitionKey } = supervisor.resolveMemberPartition(partition)
  await assert.rejects(
    supervisor.spawn({
      id: "blocked",
      command: process.execPath,
      args: ["-v"],
      partition,
      partitionTicket: { partitionKey, audience: "agent", expiresAtMs: Date.now() + 60_000 },
    }),
    { code: "sandbox_required" }
  )
})
