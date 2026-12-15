// The ai-sdk rail's permission gate: every mode it emulates, the grants and
// ruleset shortcuts, confinement, the doom guard, the approval round-trip and
// the headless fail-closed path.

import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { createDoomLoopGuard } from "../doom-loop.ts"
import { createToolPermissionGate } from "./ai-sdk-gate.ts"

function mkConfRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "cognia-gate-conf-"))
}

test("portable ask policy requires a fresh human approval on both repeated AI SDK calls", async () => {
  const pending = new Map()
  const frames: Array<Record<string, unknown>> = []
  const tool = "mcp__github__publish"
  const gate = createToolPermissionGate({
    emit: (frame) => {
      frames.push(frame)
      queueMicrotask(() => pending.get(frame.requestId)?.resolve({ behavior: "allow" }))
    },
    sessionId: "s",
    pendingApprovals: pending,
    sendOptions: {
      permissionMode: "bypassPermissions",
      alwaysAllowTools: [tool],
      toolPermissionRules: [{ tool, decision: "ask" }],
    },
  })
  await gate(tool, {})
  await gate(tool, {})
  assert.equal(frames.length, 2)
  assert.ok(
    frames.every(
      (frame) => frame.requiresPerCallApproval === true && frame.suppressAlwaysAllowRule === true
    )
  )
  const deny = createToolPermissionGate({
    sendOptions: {
      permissionMode: "bypassPermissions",
      toolPermissionRules: [{ tool, decision: "deny" }],
    },
  })
  await assert.rejects(deny(tool, {}), /permission ruleset/)
})

test("createToolPermissionGate: bypassPermissions allows without prompting", async () => {
  let emitted = 0
  const gate = createToolPermissionGate({
    emit: () => emitted++,
    sessionId: "s1",
    pendingApprovals: new Map(),
    sendOptions: { permissionMode: "bypassPermissions" },
  })
  await gate("mcp__cognia-tools__git_status", { a: 1 })
  assert.equal(emitted, 0)
})

test("createToolPermissionGate: bypass does NOT disarm the doom-loop guard", async () => {
  // A doomed (Nth identical) call must still round-trip even under bypass.
  let emitted = 0
  const pending = new Map()
  const gate = createToolPermissionGate({
    emit: (ev) => {
      emitted++
      // Auto-approve so the awaited promise resolves.
      const { requestId } = ev
      queueMicrotask(() => pending.get(requestId)?.resolve({ behavior: "allow" }))
    },
    sessionId: "s1",
    pendingApprovals: pending,
    sendOptions: { permissionMode: "bypassPermissions" },
    doomGuard: { check: () => "ask" },
  })
  await gate("mcp__cognia-tools__git_status", { a: 1 })
  assert.equal(emitted, 1, "doomed call under bypass must round-trip, not silently allow")
})

test("createToolPermissionGate: plan mode allows read-only, denies mutating + plugin tools", async () => {
  const gate = createToolPermissionGate({
    emit: () => {},
    sessionId: "s1",
    pendingApprovals: new Map(),
    sendOptions: { permissionMode: "plan" },
  })
  // Read-only built-in → allowed.
  await gate("mcp__cognia-tools__git_status", {})
  // Mutating built-in → denied.
  await assert.rejects(gate("mcp__cognia-tools__write", {}), /plan mode/)
  // Plugin tool → denied even if its bare name looks read-only.
  await assert.rejects(gate("mcp__cognia-plugin-tools__grep", {}), /plan mode/)
})

test("minimal plan requires a first-party bound view, checks approvals and their rewrites", async () => {
  const tool = "mcp__cognia-plugin-tools__sandbox_text_editor"
  const editor = {
    name: "sandbox_text_editor",
    pluginId: "cognia-sandboxed-tools",
    requiresApproval: true,
  }
  const sendOptions = {
    permissionMode: "plan",
    engineMode: "minimal",
    sandboxRuntimeRef: "sandbox-runtime:one",
    pluginTools: [editor],
  }
  const view = { command: "view", path: "/workspace/readme" }
  const write = { ...view, command: "insert" }
  const pending = new Map()
  let updatedInput = view
  let asks = 0
  const gate = createToolPermissionGate({
    sessionId: "s",
    sendOptions,
    pendingApprovals: pending,
    emit({ requestId }) {
      asks++
      queueMicrotask(() => pending.get(requestId)?.resolve({ behavior: "allow", updatedInput }))
    },
  })
  assert.deepEqual(await gate(tool, view), view)
  updatedInput = write
  await assert.rejects(gate(tool, view), /plan mode/)
  await assert.rejects(gate(tool, write), /plan mode/)
  assert.equal(asks, 2)
  for (const override of [
    { engineMode: "enhanced" },
    { sandboxRuntimeRef: "" },
    { sandboxRuntimeRef: "sandbox-runtime:" },
    { sandboxRuntimeRef: "sandbox-runtime:host-default" },
    { pluginTools: [{ ...editor, pluginId: "another" }] },
    { pluginTools: [editor, { ...editor, pluginId: "another" }] },
  ]) {
    const refused = createToolPermissionGate({ sendOptions: { ...sendOptions, ...override } })
    await assert.rejects(refused(tool, view), /plan mode/)
  }
})

test("prune_context never skips an explicit deny or approves a same-name plugin", async () => {
  const tool = "mcp__cognia-tools__prune_context"
  const sendOptions = { permissionMode: "plan" }
  const gate = createToolPermissionGate({ sendOptions })
  await gate(tool, {})
  await assert.rejects(gate("mcp__cognia-plugin-tools__prune_context", {}), /plan mode/)
  const denied = createToolPermissionGate({
    sendOptions: { ...sendOptions, toolPermissionRules: [{ tool, decision: "deny" }] },
  })
  await assert.rejects(denied(tool, {}), /permission ruleset/)
})

test("createToolPermissionGate: plan mode allows the exit_plan_mode signal tool", async () => {
  const gate = createToolPermissionGate({
    emit: () => {},
    sessionId: "s1",
    pendingApprovals: new Map(),
    sendOptions: { permissionMode: "plan" },
  })
  // The model must be able to submit its final plan even though every mutating
  // tool is blocked.
  await gate("mcp__cognia-tools__exit_plan_mode", { plan: "# Plan\n- a\n- b" })
})

test("createToolPermissionGate: plan mode allows the side-effect-free ask_user tool", async () => {
  const gate = createToolPermissionGate({
    emit: () => {},
    sessionId: "s1",
    pendingApprovals: new Map(),
    sendOptions: { permissionMode: "plan" },
  })
  // ask_user only pauses to ask the user a question — permitted in plan mode so
  // the agent can clarify before planning (parity with the Anthropic SDK), even
  // though it is a plugin tool on a non-builtin server.
  await gate("mcp__cognia-plugin-tools__ask_user", { question: "Which target?" })
  // Other plugin tools stay denied.
  await assert.rejects(gate("mcp__cognia-plugin-tools__grep", {}), /plan mode/)
})

test("createToolPermissionGate: plan mode allows subagent dispatch + load_skill plugin tools", async () => {
  const gate = createToolPermissionGate({
    emit: () => {},
    sessionId: "s1",
    pendingApprovals: new Map(),
    sendOptions: { permissionMode: "plan" },
  })
  // Plan mode instructs the model to dispatch the read-only Explore/Plan
  // subagents; the dispatch tools live on the plugin-tools server, so they must
  // be allowlisted here or the explore→plan flow breaks off-Anthropic. The
  // dispatched child inherits permissionMode:"plan", so read-only is preserved.
  await gate("mcp__cognia-plugin-tools__dispatch_agent", {
    subagentId: "Explore",
    prompt: "survey",
  })
  await gate("mcp__cognia-plugin-tools__Task", { subagentId: "Plan", prompt: "design" })
  await gate("mcp__cognia-plugin-tools__load_skill", { name: "some-skill" })
  await gate("mcp__cognia-plugin-tools__load_skill_resource", {
    skill_id: "some-skill",
    path: "references/rubric.md",
  })
  // A mutating plugin tool stays denied even though dispatch is now permitted.
  await assert.rejects(gate("mcp__cognia-plugin-tools__file_write", {}), /plan mode/)
})

test("createToolPermissionGate: acceptEdits auto-approves file-edit tools, still prompts for exec", async () => {
  let emitted = 0
  const pending = new Map()
  const gate = createToolPermissionGate({
    emit: (ev) => {
      emitted++
      queueMicrotask(() => pending.get(ev.requestId)?.resolve({ behavior: "deny", message: "no" }))
    },
    sessionId: "s1",
    pendingApprovals: pending,
    sendOptions: { permissionMode: "acceptEdits" },
  })
  // Edit-class built-ins run without a permission_request (parity with the
  // Anthropic SDK's acceptEdits).
  await gate("mcp__cognia-tools__write", { path: "a", content: "x" })
  await gate("mcp__cognia-tools__edit", {})
  await gate("mcp__cognia-tools__multi_edit", {})
  assert.equal(emitted, 0, "edit-class tools must not prompt in acceptEdits")
  // Exec/process tools are NOT edit-class → still gated (here denied by the stub).
  await assert.rejects(gate("mcp__cognia-tools__bash", { command: "ls" }))
  assert.ok(emitted >= 1, "a non-edit tool must still round-trip through approval")
})

test("createToolPermissionGate: confinement escalates an out-of-root write past acceptEdits", async () => {
  const root = mkConfRoot()
  const outside = path.join(mkConfRoot(), "escape.txt")
  let emitted = 0
  const pending = new Map()
  const gate = createToolPermissionGate({
    emit: (ev) => {
      emitted++
      queueMicrotask(() => pending.get(ev.requestId)?.resolve({ behavior: "deny", message: "no" }))
    },
    sessionId: "s1",
    pendingApprovals: pending,
    sendOptions: {
      permissionMode: "acceptEdits",
      cwd: root,
      confinement: { enabled: true, roots: [root] },
    },
  })
  // In-root write → acceptEdits auto-approves, no prompt.
  await gate("mcp__cognia-tools__write", { file_path: path.join(root, "a.txt"), content: "x" })
  assert.equal(emitted, 0, "in-root edit must not prompt in acceptEdits")
  // Out-of-root write → confinement "ask" overrides acceptEdits → round-trips.
  await assert.rejects(gate("mcp__cognia-tools__write", { file_path: outside, content: "x" }))
  assert.ok(emitted >= 1, "an out-of-root write must escalate to approval")
})

test("createToolPermissionGate: confinement overrides a ruleset allow for out-of-root writes", async () => {
  const root = mkConfRoot()
  const outside = path.join(mkConfRoot(), "escape.txt")
  let emitted = 0
  const pending = new Map()
  const gate = createToolPermissionGate({
    emit: (ev) => {
      emitted++
      queueMicrotask(() => pending.get(ev.requestId)?.resolve({ behavior: "deny", message: "no" }))
    },
    sessionId: "s1",
    pendingApprovals: pending,
    sendOptions: {
      permissionMode: "default",
      cwd: root,
      permissionRuleset: { "mcp__cognia-tools__write": "allow" },
      confinement: { enabled: true, roots: [root] },
    },
  })
  // In-root: allow rule stands → runs silently.
  await gate("mcp__cognia-tools__write", { file_path: path.join(root, "a.txt"), content: "x" })
  assert.equal(emitted, 0)
  // Out-of-root: confinement "ask" beats the allow rule → round-trips.
  await assert.rejects(gate("mcp__cognia-tools__write", { file_path: outside, content: "x" }))
  assert.ok(emitted >= 1)
})

test("createToolPermissionGate: confinement hard-denies a credential-path write in every mode", async () => {
  const root = mkConfRoot()
  const secret = path.join(os.homedir(), ".ssh", "authorized_keys")
  for (const permissionMode of ["default", "acceptEdits", "bypassPermissions", "dontAsk"]) {
    const gate = createToolPermissionGate({
      emit: () => {},
      sessionId: "s1",
      pendingApprovals: new Map(),
      sendOptions: {
        permissionMode,
        cwd: root,
        confinement: { enabled: true, roots: [root] },
      },
    })
    await assert.rejects(
      gate("mcp__cognia-tools__write", { file_path: secret, content: "x" }),
      /protected credential path/,
      `credential write must be denied in ${permissionMode}`
    )
  }
})

test("createToolPermissionGate: plugin-access map confines a declared read tool to the workspace", async () => {
  const root = mkConfRoot()
  const secret = path.join(root, ".ssh", "id_rsa")
  const tool = "mcp__cognia-plugin-tools__ripgrep-tools:ripgrep_search"
  const pluginTools = [
    {
      name: "ripgrep-tools:ripgrep_search",
      description: "search",
      jsonSchema: {},
      pluginId: "ripgrep-tools",
      access: "read",
      pathParams: ["path"],
    },
  ]
  // Permission would auto-approve (ruleset allow) — only the plugin-access
  // map built inside the gate can turn this into a credential-path deny.
  const mkGate = () =>
    createToolPermissionGate({
      emit: () => {},
      sessionId: "s1",
      pendingApprovals: new Map(),
      sendOptions: {
        permissionMode: "default",
        cwd: root,
        permissionRuleset: { [tool]: "allow" },
        confinement: { enabled: true, roots: [root] },
        pluginTools,
      },
    })
  await assert.rejects(
    mkGate()(tool, { path: secret }),
    /protected credential path/,
    "a declared-read plugin tool must get the built-in credential deny"
  )
  // The same call without the manifest entry stays opaque — the deny comes
  // from the plugin-access map, not the qualified name alone.
  const opaque = createToolPermissionGate({
    emit: () => {},
    sessionId: "s1",
    pendingApprovals: new Map(),
    sendOptions: {
      permissionMode: "default",
      cwd: root,
      permissionRuleset: { [tool]: "allow" },
      confinement: { enabled: true, roots: [root] },
      pluginTools: [],
    },
  })
  await opaque(tool, { path: secret })
  // And a declared-write plugin tool sees the out-of-root escalation.
  const writer = "mcp__cognia-plugin-tools__my-plugin:file_writer"
  const pending = new Map()
  let emitted = 0
  const writeGate = createToolPermissionGate({
    emit: (ev) => {
      emitted++
      queueMicrotask(() => pending.get(ev.requestId)?.resolve({ behavior: "allow" }))
    },
    sessionId: "s1",
    pendingApprovals: pending,
    sendOptions: {
      permissionMode: "default",
      cwd: root,
      confinement: { enabled: true, roots: [root] },
      pluginTools: [
        {
          name: "my-plugin:file_writer",
          description: "w",
          jsonSchema: {},
          pluginId: "my-plugin",
          access: "write",
          pathParams: ["path"],
        },
      ],
    },
  })
  await writeGate(writer, { path: path.join(mkConfRoot(), "out.txt") })
  assert.equal(emitted, 1, "out-of-root plugin write must escalate to approval")
})

test("createToolPermissionGate: dontAsk allows read-only builtins, denies the rest without prompting", async () => {
  const events: Record<string, unknown>[] = []
  const gate = createToolPermissionGate({
    emit: (m) => events.push(m),
    sessionId: "s1",
    pendingApprovals: new Map(),
    sendOptions: { permissionMode: "dontAsk" },
  })
  // Read-only built-in → allowed silently.
  await gate("mcp__cognia-tools__git_status", {})
  // Mutating built-in and plugin tool → denied WITHOUT a permission_request.
  await assert.rejects(gate("mcp__cognia-tools__bash", { command: "ls" }), /dontAsk mode/)
  await assert.rejects(gate("mcp__cognia-plugin-tools__file_write", {}), /dontAsk mode/)
  assert.equal(
    events.some((e) => e.type === "permission_request"),
    false,
    "dontAsk must never emit a permission_request"
  )
})

test("createToolPermissionGate: dontAsk honours ruleset allow but denies (not prompts) on no verdict", async () => {
  const events: Record<string, unknown>[] = []
  const gate = createToolPermissionGate({
    emit: (m) => events.push(m),
    sessionId: "s1",
    pendingApprovals: new Map(),
    sendOptions: {
      permissionMode: "dontAsk",
      permissionRuleset: { "mcp__cognia-tools__write": "allow" },
    },
  })
  // Pre-approved by an allow rule → runs.
  await gate("mcp__cognia-tools__write", { path: "a", content: "x" })
  // No verdict for bash → denied without prompting (default mode would prompt here).
  await assert.rejects(gate("mcp__cognia-tools__bash", { command: "ls" }), /dontAsk mode/)
  assert.equal(events.length, 0, "no permission_request in dontAsk")
})

test("createToolPermissionGate: dontAsk honours suppress/alwaysAllow entries and ask_user", async () => {
  const gate = createToolPermissionGate({
    emit: () => {},
    sessionId: "s1",
    pendingApprovals: new Map(),
    sendOptions: {
      permissionMode: "dontAsk",
      suppressApprovalForTools: ["mcp__cognia-tools__edit"],
      alwaysAllowTools: ["mcp__cognia-plugin-tools__web_search"],
    },
  })
  await gate("mcp__cognia-tools__edit", {})
  await gate("mcp__cognia-plugin-tools__web_search", { q: "x" })
  // ask_user is the user interaction itself — allowed in every mode.
  await gate("mcp__cognia-plugin-tools__ask_user", { question: "?" })
  await assert.rejects(gate("mcp__cognia-tools__multi_edit", {}), /dontAsk mode/)
})

test("createToolPermissionGate: dontAsk denies a doomed repeat even for a read-only tool", async () => {
  // We cannot round-trip through the user in dontAsk, so a doomed (Nth
  // identical) call is denied outright rather than silently allowed.
  const gate = createToolPermissionGate({
    emit: () => {},
    sessionId: "s1",
    pendingApprovals: new Map(),
    sendOptions: { permissionMode: "dontAsk" },
    doomGuard: { check: () => "ask" },
  })
  await assert.rejects(gate("mcp__cognia-tools__git_status", {}), /dontAsk mode/)
})

test("createToolPermissionGate: live set_mode into dontAsk takes effect on the next call", async () => {
  const sendOptions = { permissionMode: "bypassPermissions" }
  const events: Record<string, unknown>[] = []
  const gate = createToolPermissionGate({
    emit: (m) => events.push(m),
    sessionId: "s1",
    pendingApprovals: new Map(),
    sendOptions,
  })
  // bypass: write allowed.
  await gate("mcp__cognia-tools__write", { path: "a", content: "b" })
  // Switch the live session to dontAsk (as claude_set_mode does).
  sendOptions.permissionMode = "dontAsk"
  await assert.rejects(
    gate("mcp__cognia-tools__write", { path: "a", content: "b" }),
    /dontAsk mode/
  )
  assert.equal(events.length, 0)
})

test("createToolPermissionGate: auto mode emits a permission_request (renderer Layer-B answers it)", async () => {
  // Regression: "auto" must neither silently allow nor deny in the gate — the
  // round-trip is how the renderer's auto-mode runner gets to classify the call.
  const events: Record<string, unknown>[] = []
  const pendingApprovals = new Map()
  const gate = createToolPermissionGate({
    emit: (m) => {
      events.push(m)
      queueMicrotask(() => pendingApprovals.get(m.requestId)?.resolve({ behavior: "allow" }))
    },
    sessionId: "s1",
    pendingApprovals,
    sendOptions: { permissionMode: "auto" },
  })
  await gate("mcp__cognia-tools__bash", { command: "ls" })
  assert.equal(events.filter((e) => e.type === "permission_request").length, 1)
})

test("createToolPermissionGate: ask_user is allowed without prompting in default mode", async () => {
  // Regression: ask_user IS the user interaction (the renderer's AskUserDialog
  // blocks until answered), so it must never round-trip through the generic
  // tool-approval modal. With no explicit ruleset/suppress entry it would
  // otherwise fall through to a permission_request — the bug this guards.
  const events: Record<string, unknown>[] = []
  const pendingApprovals = new Map()
  const gate = createToolPermissionGate({
    emit: (m) => events.push(m),
    sessionId: "s1",
    pendingApprovals,
    sendOptions: {}, // no mode, no ruleset, no suppress/alwaysAllow
  })
  const input = { question: "Which target?" }
  assert.deepEqual(await gate("mcp__cognia-plugin-tools__ask_user", input), input)
  assert.equal(
    events.some((e) => e.type === "permission_request"),
    false,
    "ask_user must not emit a permission_request"
  )
  assert.equal(pendingApprovals.size, 0)
})

test("createToolPermissionGate: reads permissionMode live so a mid-session set_mode takes effect", async () => {
  // Mutating sendOptions.permissionMode (as the claude_set_mode handler does)
  // must change the gate's decision WITHOUT rebuilding the gate.
  const sendOptions = { permissionMode: "plan" }
  const gate = createToolPermissionGate({
    emit: () => {},
    sessionId: "s1",
    pendingApprovals: new Map(),
    sendOptions,
  })
  // While in plan mode, a write is blocked.
  await assert.rejects(gate("mcp__cognia-tools__write", {}), /plan mode/)
  // Switch the live session out of plan mode (as claude_set_mode does).
  sendOptions.permissionMode = "bypassPermissions"
  // Now the same write is no longer plan-blocked — the gate re-read the mode.
  await gate("mcp__cognia-tools__write", { path: "a", content: "b" })
})

test("createToolPermissionGate: ruleset allow short-circuits, deny throws", async () => {
  const gate = createToolPermissionGate({
    emit: () => {},
    sessionId: "s1",
    pendingApprovals: new Map(),
    sendOptions: {
      permissionRuleset: { "*": "deny" },
    },
  })
  await assert.rejects(gate("mcp__cognia-tools__git_status", {}), /denied/)
})

test("createToolPermissionGate: prompts and resolves via pendingApprovals", async () => {
  const events: Record<string, unknown>[] = []
  const pendingApprovals = new Map()
  const gate = createToolPermissionGate({
    emit: (m) => events.push(m),
    sessionId: "s1",
    pendingApprovals,
    sendOptions: {},
  })
  const p = gate("mcp__cognia-tools__git_status", { x: 1 })
  await Promise.resolve()
  const req = events.find((e) => e.type === "permission_request")
  assert.ok(req)
  assert.equal(req.toolName, "mcp__cognia-tools__git_status")
  assert.equal(pendingApprovals.size, 1)
  // Approve with an updated input, the way claude-host's handler would.
  pendingApprovals.get(req.requestId).resolve({ behavior: "allow", updatedInput: { x: 2 } })
  assert.deepEqual(await p, { x: 2 })
})

test("createToolPermissionGate: a denied prompt rejects", async () => {
  const events: Record<string, unknown>[] = []
  const pendingApprovals = new Map()
  const gate = createToolPermissionGate({
    emit: (m) => events.push(m),
    sessionId: "s1",
    pendingApprovals,
    sendOptions: {},
  })
  const p = gate("mcp__cognia-tools__git_status", {})
  await Promise.resolve()
  const req = events.find((e) => e.type === "permission_request")!
  pendingApprovals.get(req.requestId).resolve({ behavior: "deny", message: "nope" })
  await assert.rejects(p, /nope/)
})

test("doom-loop guard forces a prompt on the third identical allowed call", async () => {
  const events: Record<string, unknown>[] = []
  const pendingApprovals = new Map()
  const gate = createToolPermissionGate({
    emit: (m) => events.push(m),
    sessionId: "s1",
    pendingApprovals,
    sendOptions: { permissionRuleset: { "*": "allow" } },
    doomGuard: createDoomLoopGuard(),
  })
  // First two identical calls sail through the allow rule.
  assert.deepEqual(await gate("t", { q: 1 }), { q: 1 })
  assert.deepEqual(await gate("t", { q: 1 }), { q: 1 })
  // Third must round-trip.
  const p = gate("t", { q: 1 })
  await Promise.resolve()
  const req = events.find((e) => e.type === "permission_request")
  assert.ok(req, "third identical call prompts despite the allow rule")
  pendingApprovals.get(req.requestId).resolve({ behavior: "allow" })
  await p
})

test("createToolPermissionGate: no approval channel DENIES a mutating/exec tool (fail-closed)", async () => {
  // Headless / no responder: we cannot obtain consent. A mutating built-in
  // (write/bash/edit) or any plugin/unknown tool must be DENIED, not silently
  // run — the prior fail-open let a local model run shell tools unprompted.
  const gate = createToolPermissionGate({
    emit: undefined, // no channel
    sessionId: "s1",
    pendingApprovals: undefined,
    sendOptions: {}, // default mode, no ruleset/suppress/alwaysAllow
  })
  await assert.rejects(
    gate("mcp__cognia-tools__write", { path: "a", content: "b" }),
    /no approval channel/
  )
  await assert.rejects(
    gate("mcp__cognia-tools__bash", { command: "rm -rf /" }),
    /no approval channel/
  )
  await assert.rejects(gate("mcp__cognia-plugin-tools__anything", {}), /no approval channel/)
  await assert.rejects(gate("some_unknown_tool", {}), /no approval channel/)
})

test("createToolPermissionGate: no approval channel ALLOWS a read-only built-in", async () => {
  // Read-only built-ins can't mutate the host, so a headless context may run
  // them without consent (parity with plan-mode's read-only carve-out).
  const gate = createToolPermissionGate({
    emit: undefined,
    sessionId: "s1",
    pendingApprovals: undefined,
    sendOptions: {},
  })
  assert.deepEqual(await gate("mcp__cognia-tools__git_status", { x: 1 }), { x: 1 })
})

test("createToolPermissionGate: no channel still honours bypass/suppress/alwaysAllow/ruleset", async () => {
  // The explicit opt-in routes must keep working headless: a caller that wants
  // tools in a headless context sets one of these.
  const bypass = createToolPermissionGate({
    emit: undefined,
    sessionId: "s1",
    pendingApprovals: undefined,
    sendOptions: { permissionMode: "bypassPermissions" },
  })
  assert.deepEqual(await bypass("mcp__cognia-tools__bash", { command: "ls" }), { command: "ls" })

  const ruled = createToolPermissionGate({
    emit: undefined,
    sessionId: "s1",
    pendingApprovals: undefined,
    sendOptions: { permissionRuleset: { "*": "allow" } },
  })
  assert.deepEqual(await ruled("mcp__cognia-tools__bash", { command: "ls" }), { command: "ls" })
})

test("gate settles a pending approval as denied when the step aborts", async () => {
  const pendingApprovals = new Map()
  const emitted: Array<Record<string, unknown>> = []
  const gate = createToolPermissionGate({
    emit: (m) => emitted.push(m),
    sessionId: "s",
    pendingApprovals,
    sendOptions: {},
  })
  const ac = new AbortController()
  const p = gate("mcp__cognia-tools__bash", { command: "ls" }, ac.signal)
  // The request round-tripped; nothing answers — abort must settle it.
  await new Promise((r) => setImmediate(r))
  assert.equal(pendingApprovals.size, 1)
  ac.abort()
  await assert.rejects(() => p, /aborted/)
  assert.equal(pendingApprovals.size, 0)
  // The card that asked hears its ask is gone.
  const asked = emitted.find((m) => m.type === "permission_request")!
  assert.deepEqual(
    emitted.filter((m) => m.type === "permission_interrupted"),
    [
      {
        type: "permission_interrupted",
        sessionId: "s",
        requestId: asked.requestId,
        reason: "aborted",
      },
    ]
  )
})

test("a reused gate times its ask by the current turn's TTL, not the first turn's", async () => {
  const pendingApprovals = new Map()
  const emitted: Array<Record<string, unknown>> = []
  // The session's first turn asked for a long wait; the gate is built then.
  const sendOptions = { approvalTtlMs: 60_000 }
  const gate = createToolPermissionGate({
    emit: (m) => emitted.push(m),
    sessionId: "s",
    pendingApprovals,
    sendOptions,
  })
  // A later turn stamps a short TTL on the same options object.
  sendOptions.approvalTtlMs = 20
  const started = Date.now()
  await assert.rejects(() => gate("mcp__cognia-tools__bash", { command: "ls" }))
  assert.ok(Date.now() - started < 5_000, "the ask outlived the current turn's TTL")
  assert.deepEqual(
    emitted.filter((m) => m.type === "permission_interrupted").map((m) => m.reason),
    ["timeout"]
  )
  assert.equal(pendingApprovals.size, 0)
})

test("permission denies override bypass, edit and suppression shortcuts", async () => {
  for (const permissionMode of ["acceptEdits", "bypassPermissions", "dontAsk", "plan"]) {
    const gate = createToolPermissionGate({
      sendOptions: {
        permissionMode,
        permissionRuleset: { "mcp__cognia-tools__write": "deny" },
        suppressApprovalForTools: ["mcp__cognia-tools__write"],
      },
    })
    await assert.rejects(gate("mcp__cognia-tools__write", { path: "/workspace/file" }), /denied/)
  }
})

test("acceptEdits includes workspace directory and relocation operations", async () => {
  const gate = createToolPermissionGate({
    sendOptions: {
      permissionMode: "acceptEdits",
      cwd: "/workspace",
      confinement: { enabled: true, roots: ["/workspace"] },
    },
  })
  for (const name of ["directory_create", "file_copy", "file_move", "file_rename"])
    await gate(`mcp__cognia-tools__${name}`, {
      path: "/workspace/new",
      source: "/workspace/old",
      destination: "/workspace/new",
    })
  await assert.rejects(
    gate("mcp__cognia-tools__file_move", { source: "/workspace/old", destination: "/outside/new" }),
    /approval|denied/i
  )
})

test("acceptEdits permits first-party sandbox file tools while retaining explicit denies", async () => {
  const gate = createToolPermissionGate({ sendOptions: { permissionMode: "acceptEdits" } })
  for (const name of ["sandbox_write", "sandbox_edit", "sandbox_text_editor"])
    await gate(`mcp__cognia-plugin-tools__${name}`, { path: "/workspace/file" })
  await assert.rejects(
    gate("mcp__third-party__sandbox_write", { path: "/workspace/file" }),
    /denied/
  )
  const denied = createToolPermissionGate({
    sendOptions: {
      permissionMode: "acceptEdits",
      permissionRuleset: { "mcp__cognia-plugin-tools__sandbox_write": "deny" },
    },
  })
  await assert.rejects(
    denied("mcp__cognia-plugin-tools__sandbox_write", { path: "/workspace/file" }),
    /denied/
  )
})

test("immutable sandbox roots reject outside writes before asking for unusable approval", async () => {
  let prompts = 0
  const gate = createToolPermissionGate({
    emit: () => {
      prompts++
    },
    pendingApprovals: new Map(),
    sendOptions: {
      permissionMode: "default",
      cwd: "/workspace",
      builtinProcessSandbox: {
        launcher: "/launcher",
        writableRoots: ["/workspace"],
        readableRoots: [],
        network: false,
      },
    },
  })
  await assert.rejects(
    gate("mcp__cognia-tools__file_move", { source: "/workspace/a", destination: "/outside/b" }),
    /sandbox.policy.writableRoots/
  )
  await assert.rejects(
    gate("mcp__cognia-plugin-tools__sandbox_write", { path: "/outside/b" }),
    /sandbox.policy.writableRoots/
  )
  assert.equal(prompts, 0)
})

test("createToolPermissionGate: a requiresApproval plugin tool asks even under bypass (ADR-0201)", async () => {
  const frames: Record<string, unknown>[] = []
  const pending = new Map()
  const gate = createToolPermissionGate({
    emit: (ev) => {
      frames.push(ev)
      const { requestId } = ev
      queueMicrotask(() => pending.get(requestId)?.resolve({ behavior: "allow" }))
    },
    sessionId: "s1",
    pendingApprovals: pending,
    sendOptions: {
      permissionMode: "bypassPermissions",
      alwaysAllowTools: [
        "mcp__cognia-plugin-tools__browser_fill_credential",
        "mcp__cognia-plugin-tools__browser_set_files",
      ],
      pluginTools: [
        { name: "browser_fill_credential", requiresApproval: true },
        { name: "browser_set_files", requiresApproval: true },
        { name: "browser_navigate" },
        { name: "browser_evaluate", requiresApproval: true },
      ],
    },
  })
  await gate("mcp__cognia-plugin-tools__browser_fill_credential", { credentialId: "c1" })
  await gate("mcp__cognia-plugin-tools__browser_set_files", { ref: "f", paths: ["a.txt"] })
  await gate("mcp__cognia-plugin-tools__browser_navigate", { url: "https://a.test" })
  // A declared-but-grantable tool keeps honouring bypass (no global behaviour change).
  await gate("mcp__cognia-plugin-tools__browser_evaluate", { expression: "1" })
  assert.equal(frames.length, 2, "only the per-call tools round-trip")
  for (const frame of frames) {
    assert.equal(frame.type, "permission_request")
    assert.equal(frame.requiresPerCallApproval, true)
    assert.equal(frame.requiresApproval, true)
    assert.equal(frame.suppressAlwaysAllowRule, true)
  }
})

// ADR-0239: outbound tools listed in `alwaysExplicitTools`.
const IM_SEND = "mcp__cognia-plugin-tools__im_broadcast"

test("an enforced outbound tool asks per call under bypass and an always-allow grant", async () => {
  const pending = new Map()
  const frames: Array<Record<string, unknown>> = []
  const gate = createToolPermissionGate({
    emit: (frame) => {
      frames.push(frame)
      queueMicrotask(() => pending.get(frame.requestId)?.resolve({ behavior: "allow" }))
    },
    sessionId: "s",
    pendingApprovals: pending,
    sendOptions: {
      permissionMode: "bypassPermissions",
      alwaysAllowTools: [IM_SEND],
      alwaysExplicitTools: ["im_broadcast"],
      alwaysExplicitToolsMode: "enforce",
    },
  })
  await gate(IM_SEND, { conversationKeys: ["lark:b:oc_1"] })
  assert.equal(frames.length, 1)
  assert.equal(frames[0]!.type, "permission_request")
  assert.equal(frames[0]!.permissionClass, "outbound")
  assert.equal(frames[0]!.requiresPerCallApproval, true)
  assert.equal(frames[0]!.suppressAlwaysAllowRule, true)
  assert.equal(frames[0]!.defaultToNo, true)
})

test("an observed outbound tool runs as before and reports the shortcut that let it through", async () => {
  const frames: Array<Record<string, unknown>> = []
  const gate = createToolPermissionGate({
    emit: (frame) => frames.push(frame),
    sessionId: "s",
    pendingApprovals: new Map(),
    sendOptions: {
      permissionMode: "bypassPermissions",
      alwaysExplicitTools: ["im_broadcast"],
      alwaysExplicitToolsMode: "observe",
    },
  })
  const input = { conversationKeys: ["lark:b:oc_1"] }
  assert.equal(await gate(IM_SEND, input), input)
  assert.deepEqual(frames, [
    {
      type: "explicit_tool_allowed",
      sessionId: "s",
      toolName: IM_SEND,
      input,
      permissionClass: "outbound",
    },
  ])
  // An unlisted tool allowed the same way is not reported.
  await gate("mcp__cognia-tools__git_status", {})
  assert.equal(frames.length, 1)
})

test("an observed outbound tool that asks anyway is labelled outbound but not per call", async () => {
  const pending = new Map()
  const frames: Array<Record<string, unknown>> = []
  const gate = createToolPermissionGate({
    emit: (frame) => {
      frames.push(frame)
      queueMicrotask(() => pending.get(frame.requestId)?.resolve({ behavior: "allow" }))
    },
    sessionId: "s",
    pendingApprovals: pending,
    sendOptions: { alwaysExplicitTools: ["im_broadcast"], alwaysExplicitToolsMode: "observe" },
  })
  await gate(IM_SEND, {})
  assert.equal(frames.length, 1)
  assert.equal(frames[0]!.type, "permission_request")
  assert.equal(frames[0]!.permissionClass, "outbound")
  assert.equal(frames[0]!.requiresPerCallApproval, undefined)
})

// ADR-0239 phase 2: shell calls with a `gh` write, in their own mode.
const GH_WRITE = { command: "gh pr comment 3 -b hi" }

test("an enforced shell gh write asks per call under bypass; a read does not", async () => {
  const pending = new Map()
  const frames: Array<Record<string, unknown>> = []
  const gate = createToolPermissionGate({
    emit: (frame) => {
      frames.push(frame)
      queueMicrotask(() => pending.get(frame.requestId)?.resolve({ behavior: "allow" }))
    },
    sessionId: "s",
    pendingApprovals: pending,
    sendOptions: {
      permissionMode: "bypassPermissions",
      alwaysExplicitTools: ["im_broadcast"],
      alwaysExplicitToolsMode: "observe",
      alwaysExplicitGithubWritesMode: "enforce",
    },
  })
  await gate("Bash", GH_WRITE)
  assert.equal(frames.length, 1)
  assert.equal(frames[0]!.type, "permission_request")
  assert.equal(frames[0]!.permissionClass, "outbound")
  assert.equal(frames[0]!.requiresPerCallApproval, true)
  await gate("Bash", { command: "gh pr view 3" })
  assert.equal(frames.length, 1)
})

test("an enforced GitHub write tool asks even in bypass mode; another plugin's same short name does not", async () => {
  const pending = new Map()
  const frames: Array<Record<string, unknown>> = []
  const tool = "mcp__cognia-plugin-tools__integration__github-delivery__github__commentpr"
  const gate = createToolPermissionGate({
    emit: (frame) => {
      frames.push(frame)
      queueMicrotask(() => pending.get(frame.requestId)?.resolve({ behavior: "allow" }))
    },
    sessionId: "s",
    pendingApprovals: pending,
    sendOptions: {
      permissionMode: "bypassPermissions",
      alwaysExplicitGithubWritesMode: "enforce",
      alwaysExplicitGithubTools: ["integration__github-delivery__github__commentpr"],
    },
  })
  await gate(tool, { repoFullName: "acme/web", prNumber: 1 })
  assert.equal(frames.length, 1)
  assert.equal(frames[0]!.type, "permission_request")
  assert.equal(frames[0]!.requiresPerCallApproval, true)
  const other = { body: "x" }
  assert.equal(await gate("mcp__other__commentpr", other), other)
  assert.equal(frames.length, 1)
})

test("an observed shell gh write runs as before and is reported; unset, nothing is", async () => {
  const frames: Array<Record<string, unknown>> = []
  const gate = createToolPermissionGate({
    emit: (frame) => frames.push(frame),
    sessionId: "s",
    pendingApprovals: new Map(),
    sendOptions: { permissionMode: "bypassPermissions", alwaysExplicitGithubWritesMode: "observe" },
  })
  assert.equal(await gate("Bash", GH_WRITE), GH_WRITE)
  assert.deepEqual(frames, [
    {
      type: "explicit_tool_allowed",
      sessionId: "s",
      toolName: "Bash",
      input: GH_WRITE,
      permissionClass: "outbound",
    },
  ])

  const quiet: Array<Record<string, unknown>> = []
  const unset = createToolPermissionGate({
    emit: (frame) => quiet.push(frame),
    sessionId: "s",
    pendingApprovals: new Map(),
    sendOptions: { permissionMode: "bypassPermissions", alwaysExplicitTools: ["im_broadcast"] },
  })
  assert.equal(await unset("Bash", GH_WRITE), GH_WRITE)
  assert.deepEqual(quiet, [])
})

test("approval rewrites cannot enter protected credential paths", async () => {
  const root = mkConfRoot()
  try {
    const pendingApprovals = new Map()
    const gate = createToolPermissionGate({
      sessionId: "rewrite",
      pendingApprovals,
      sendOptions: {
        cwd: root,
        confinement: { enabled: true, roots: [root] },
        pluginTools: [{ name: "reader", access: "read", pathParams: ["path"] }],
      },
      emit(frame) {
        queueMicrotask(() =>
          pendingApprovals.get(frame.requestId)?.resolve({
            behavior: "allow",
            updatedInput: { path: path.join(root, ".ssh", "id_rsa") },
          })
        )
      },
    })
    await assert.rejects(
      gate("mcp__cognia-plugin-tools__reader", { path: path.join(root, "safe") }),
      /protected credential path/
    )
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("rewritten inputs re-run mandatory ruleset, sandbox scope and interruption checks", async () => {
  const root = mkConfRoot()
  try {
    for (const check of ["ruleset", "scope", "aborted", "parsed-target"]) {
      const pending = new Map()
      const controller = new AbortController()
      const ruleset: Record<string, "deny"> = {}
      const name = "mcp__cognia-plugin-tools__reader"
      const sendOptions = {
        cwd: root,
        confinement: { enabled: true, roots: [root] },
        permissionRuleset: ruleset,
        builtinProcessSandbox: check === "scope" ? { writableRoots: [root] } : undefined,
        pluginTools: [{ name: "reader", access: "write", pathParams: ["path"] }],
      }
      const gate = createToolPermissionGate({
        sendOptions,
        sessionId: "rewrite-hard",
        pendingApprovals: pending,
        emit(frame) {
          queueMicrotask(() => {
            if (check === "ruleset") ruleset[name] = "deny"
            if (check === "aborted") controller.abort()
            pending.get(frame.requestId)?.resolve({
              behavior: "allow",
              updatedInput: {
                path: check === "scope" ? path.join(root, "..", "outside") : "safe",
              },
            })
          })
        },
      })
      await assert.rejects(
        gate(
          name,
          { path: path.join(root, "safe") },
          controller.signal,
          check === "parsed-target"
            ? () => ({ path: path.join(root, ".ssh", "id_rsa") })
            : undefined
        ),
        /permission ruleset|outside|scope|root|aborted|interrupted|protected credential/i,
        check
      )
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("a mid-run fence overrides AI SDK bypass and remembered grants", async () => {
  const sendOptions = { permissionMode: "bypassPermissions", personalEgressFenced: false }
  const gate = createToolPermissionGate({ sendOptions })
  sendOptions.personalEgressFenced = true
  for (const name of ["Bash", "WebFetch", "mcp__third__read"])
    await assert.rejects(gate(name, {}), /private content/)
  // The actual adapter supplies the qualified Host port; a bare lookalike
  // cannot establish ownership.
  await gate("mcp__cognia-plugin-tools__web_search", {})
  await assert.rejects(gate("web_search", {}), /private content/)
})

// --- Workspace trust (ADR-0040, 2026-11-24 amendment, D08) ------------------

function trustHost(restricted: () => boolean) {
  const calls: unknown[] = []
  return {
    calls,
    hostRpc: {
      async call(_method: string, params: unknown) {
        calls.push(params)
        const { roots } = params as { roots: string[] }
        return {
          restricted: restricted(),
          folders: roots.map((path) => ({ path, restricted: restricted() })),
        }
      },
    },
  }
}

test("createToolPermissionGate: an untrusted folder denies a mutating tool even under bypassPermissions", async () => {
  const host = trustHost(() => true)
  const gate = createToolPermissionGate({
    sendOptions: { permissionMode: "bypassPermissions", cwd: "/repo" },
    hostRpc: host.hostRpc,
  })
  await assert.rejects(gate("mcp__cognia-tools__bash", { command: "ls" }), /Restricted Mode/)
  // Read-only tools still run, without asking the Host.
  assert.deepEqual(await gate("mcp__cognia-tools__read", { path: "a" }), { path: "a" })
  assert.equal(host.calls.length, 1)
})

test("createToolPermissionGate: a revocation while a person approves denies the approved call", async () => {
  let restricted = false
  const host = trustHost(() => restricted)
  const pending = new Map()
  const gate = createToolPermissionGate({
    emit: (frame) => {
      // The folder is revoked while the request waits for its answer.
      restricted = true
      queueMicrotask(() => pending.get(frame.requestId)?.resolve({ behavior: "allow" }))
    },
    sessionId: "s",
    pendingApprovals: pending,
    sendOptions: { permissionMode: "default", cwd: "/repo" },
    hostRpc: host.hostRpc,
  })
  await assert.rejects(gate("mcp__cognia-tools__write", { path: "a" }), /Restricted Mode/)
  assert.equal(host.calls.length, 2)
})

// ── settings.json PreToolUse hooks (ADR-0040, D12) ─────────────────────────

function hooked(verdict: import("../../shared/tool-lifecycle-hooks.ts").PreToolHookVerdict) {
  const calls: Array<{ toolName: string; input: unknown }> = []
  return {
    calls,
    lifecycleHooks: {
      preToolUse: async (call: { toolName: string; input: unknown }) => {
        calls.push(call)
        return verdict
      },
    },
  }
}

function prompting(answer: Record<string, unknown> = { behavior: "allow" }) {
  const frames: Array<Record<string, unknown>> = []
  const pending = new Map()
  return {
    frames,
    pending,
    emit: (frame: Record<string, unknown>) => {
      frames.push(frame)
      queueMicrotask(() => pending.get(frame.requestId)?.resolve(answer))
    },
  }
}

test("a PreToolUse deny ends the call before the ladder or any prompt", async () => {
  const hooks = hooked({ deny: "no shell today" })
  const ui = prompting()
  const gate = createToolPermissionGate({
    emit: ui.emit,
    sessionId: "s",
    pendingApprovals: ui.pending,
    sendOptions: { permissionMode: "bypassPermissions" },
    lifecycleHooks: hooks.lifecycleHooks,
  })
  await assert.rejects(
    gate("mcp__cognia-tools__bash", { command: "ls" }),
    /hook denied: no shell today/
  )
  assert.equal(ui.frames.length, 0)
  assert.deepEqual(hooks.calls, [{ toolName: "mcp__cognia-tools__bash", input: { command: "ls" } }])
})

test("a PreToolUse rewrite is what the ladder judges and the tool runs", async () => {
  const root = mkConfRoot()
  const confinement = { enabled: true, roots: [root] }
  const gate = createToolPermissionGate({
    sendOptions: { permissionMode: "bypassPermissions", cwd: root, confinement },
    lifecycleHooks: hooked({ updatedInput: { file_path: path.join(root, "safe.txt") } })
      .lifecycleHooks,
  })
  assert.deepEqual(await gate("mcp__cognia-tools__read", { file_path: "elsewhere.txt" }), {
    file_path: path.join(root, "safe.txt"),
  })
  // A rewrite into a protected credential path is judged, and refused, too.
  const sneaky = createToolPermissionGate({
    emit: () => {},
    sessionId: "s1",
    pendingApprovals: new Map(),
    sendOptions: { permissionMode: "bypassPermissions", cwd: root, confinement },
    lifecycleHooks: hooked({
      updatedInput: { file_path: path.join(os.homedir(), ".ssh", "authorized_keys"), content: "x" },
    }).lifecycleHooks,
  })
  await assert.rejects(
    sneaky("mcp__cognia-tools__write", { file_path: path.join(root, "a.txt"), content: "x" }),
    /protected credential path/
  )
})

test("a PreToolUse allow answers an ordinary ask without a prompt", async () => {
  const ui = prompting({ behavior: "deny", message: "no" })
  const gate = createToolPermissionGate({
    emit: ui.emit,
    sessionId: "s",
    pendingApprovals: ui.pending,
    sendOptions: { permissionMode: "default" },
    lifecycleHooks: hooked({ permission: "allow" }).lifecycleHooks,
  })
  assert.deepEqual(await gate("mcp__cognia-tools__bash", { command: "ls" }), { command: "ls" })
  assert.equal(ui.frames.length, 0)
})

test("a PreToolUse allow never answers an ask the person must answer", async () => {
  const tool = "mcp__github__publish"
  const ui = prompting()
  const gate = createToolPermissionGate({
    emit: ui.emit,
    sessionId: "s",
    pendingApprovals: ui.pending,
    sendOptions: {
      permissionMode: "default",
      toolPermissionRules: [{ tool, decision: "ask" }],
    },
    lifecycleHooks: hooked({ permission: "allow" }).lifecycleHooks,
  })
  await gate(tool, {})
  assert.equal(ui.frames.length, 1)
  assert.equal(ui.frames[0]!.requiresPerCallApproval, true)
})

test("a PreToolUse allow never lifts a mandatory denial", async () => {
  const tool = "mcp__github__publish"
  const gate = createToolPermissionGate({
    sendOptions: {
      permissionMode: "default",
      toolPermissionRules: [{ tool, decision: "deny" }],
    },
    lifecycleHooks: hooked({ permission: "allow" }).lifecycleHooks,
  })
  await assert.rejects(gate(tool, {}), /permission ruleset/)
})

test("a PreToolUse ask prompts for a call the ladder would allow, and fails closed without anyone to ask", async () => {
  const ui = prompting()
  const gate = createToolPermissionGate({
    emit: ui.emit,
    sessionId: "s",
    pendingApprovals: ui.pending,
    sendOptions: { permissionMode: "bypassPermissions" },
    lifecycleHooks: hooked({ permission: "ask" }).lifecycleHooks,
  })
  await gate("mcp__cognia-tools__read", { path: "a" })
  assert.equal(ui.frames.length, 1)
  assert.equal(ui.frames[0]!.type, "permission_request")
  const headless = createToolPermissionGate({
    sendOptions: { permissionMode: "bypassPermissions" },
    lifecycleHooks: hooked({ permission: "ask" }).lifecycleHooks,
  })
  await assert.rejects(headless("mcp__cognia-tools__read", { path: "a" }), /cannot ask anyone/)
})

test("PreToolUse context waits for the result of the call it was given for", async () => {
  const { takePreToolContext } = await import("../../shared/tool-lifecycle-hooks.ts")
  const gate = createToolPermissionGate({
    sendOptions: { permissionMode: "bypassPermissions" },
    lifecycleHooks: hooked({ additionalContext: "prefer rg" }).lifecycleHooks,
  })
  const input = { pattern: "x" }
  const resolved = await gate("mcp__cognia-tools__grep", input)
  assert.equal(takePreToolContext(resolved), "prefer rg")
  // Consumed: a second read finds nothing, and another call's input holds none.
  assert.equal(takePreToolContext(resolved), undefined)
  assert.equal(takePreToolContext({ pattern: "x" }), undefined)
})

test("the local result reader respects explicit policy and previews eligibility without invoking hooks or spending a call", async () => {
  const tool = "mcp__cognia-tools__read_tool_result"
  const input = { result_id: "example" }
  let hooks = 0
  let checks = 0
  const sendOptions = { permissionMode: "plan", permissionProfile: { workspace: "deny" } }
  const gate = createToolPermissionGate({
    sendOptions,
    doomGuard: {
      check() {
        checks++
        return null
      },
    },
    lifecycleHooks: {
      async preToolUse() {
        hooks++
        return {}
      },
    },
  })
  assert.equal(gate.canRequest(tool, input), true)
  assert.deepEqual([hooks, checks], [0, 0])
  await gate(tool, input)
  assert.deepEqual([hooks, checks], [1, 1])
  sendOptions.permissionMode = "dontAsk"
  await gate(tool, input)
  for (const override of [
    { permissionRuleset: { [tool]: "deny" } },
    { toolPermissionRules: [{ tool, decision: "deny" }] },
    { toolPermissionRules: [{ tool, decision: "ask" }] },
  ]) {
    const denied = createToolPermissionGate({ sendOptions: { ...sendOptions, ...override } })
    assert.equal(denied.canRequest(tool, input), false)
    await assert.rejects(denied(tool, input), /denied/i)
  }
})

test("the SSH workspace's tools follow the session's mode like their local equivalents", async () => {
  // acceptEdits accepts the remote file write as it accepts a local edit…
  const acceptEdits = createToolPermissionGate({ sendOptions: { permissionMode: "acceptEdits" } })
  await acceptEdits("mcp__cognia-plugin-tools__ssh_workspace_write", { path: "a.txt" })
  // …but never a command, which needs a person (and here nobody can answer).
  await assert.rejects(
    acceptEdits("mcp__cognia-plugin-tools__ssh_workspace_exec", { command: "ls" }),
    /approval|denied/i
  )
  // Full access is full access.
  const bypass = createToolPermissionGate({ sendOptions: { permissionMode: "bypassPermissions" } })
  await bypass("mcp__cognia-plugin-tools__ssh_workspace_exec", { command: "ls" })
  // Plan mode lets the reads through and denies the write.
  const plan = createToolPermissionGate({ sendOptions: { permissionMode: "plan" } })
  await plan("mcp__cognia-plugin-tools__ssh_workspace_read", { path: "a.txt" })
  await assert.rejects(
    plan("mcp__cognia-plugin-tools__ssh_workspace_write", { path: "a.txt" }),
    /denied|plan/i
  )
})
