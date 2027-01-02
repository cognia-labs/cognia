import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import Ajv2020 from "ajv/dist/2020.js"
import { parse as parseYaml } from "yaml"
import { buildCompanionRequestSchemaContracts } from "./companion-request-schema-contracts.mjs"

test("room_send accepts optional one-turn skill IDs and rejects skill bodies", () => {
  const { commands } = JSON.parse(
    readFileSync(new URL("../../protocol/companion-request-schemas.json", import.meta.url), "utf8"),
  )
  const validate = new Ajv2020({ strict: false }).compile(commands.room_send)
  const turn = { sessionId: "room", content: "Review this" }
  assert.equal(validate(turn), true)
  assert.equal(validate({ ...turn, ephemeralSkillIds: ["review", "notes"] }), true)
  assert.equal(validate({ ...turn, ephemeralSkillIds: [] }), true)
  for (const value of ["notes", [""], ["  "], [null], [{ id: "notes", content: "body" }]]) {
    assert.equal(validate({ ...turn, ephemeralSkillIds: value }), false)
  }
})

test("room_send distinguishes a quiet admission from a detached reply", () => {
  const { $defs } = JSON.parse(
    readFileSync(new URL("../../protocol/companion-response-schemas.json", import.meta.url), "utf8"),
  )
  const validate = new Ajv2020({ strict: false }).compile($defs.RoomSendResult)
  assert.equal(validate({ accepted: true }), true)
  assert.equal(validate({ accepted: true, settlementId: "receipt" }), true)
  assert.equal(validate({ accepted: true, settlementId: "" }), false)
  assert.equal(validate({ accepted: true, replyExpected: false }), true)
  assert.equal(validate({ accepted: false }), true)
  assert.equal(validate({ accepted: true, replyExpected: "false" }), false)
})

test("attachment cache operations require an explicit database scope on the host", () => {
  const { commands } = JSON.parse(
    readFileSync(new URL("../../protocol/companion-request-schemas.json", import.meta.url), "utf8"),
  )
  const ajv = new Ajv2020({ strict: false })
  for (const [name, request] of Object.entries({
    connectors_attachment_list: {},
    connectors_attachment_delete: { cacheKeys: [] },
    connectors_attachment_evict_adapter: { adapterId: "local" },
    connectors_attachment_enforce_budget: { maxTotalBytes: 500 },
    connectors_attachment_fetch: { adapterId: "local", remoteRef: "ref", sourceUrl: "https://example.com/media" },
    connectors_attachment_read: { adapterId: "local", remoteRef: "ref", maxBytes: 1024 },
  })) {
    const validate = ajv.compile(commands[name])
    assert.equal(validate(request), false, name)
    assert.equal(validate({ ...request, cacheScope: "account-local" }), true, name)
  }
  assert.ok(commands.connectors_matrix_encrypted_media_fetch.required.includes("cacheScope"))
})

test("the generated attachment commands require the same scope aliases as the host", () => {
  const { commands } = inspectCommittedContract().desiredHostCommandCatalog
  const requests = commands.filter(
    ({ name }) =>
      name.startsWith("connectors_attachment_") || name === "connectors_matrix_encrypted_media_fetch",
  )
  assert.equal(requests.length, 7)
  for (const { name, inputSchema } of requests) {
    assert.deepEqual(inputSchema.properties.cache_scope, inputSchema.properties.cacheScope, name)
    assert.ok(
      inputSchema.allOf.some(
        ({ anyOf }) =>
          anyOf?.some(({ required }) => required?.includes("cache_scope")) &&
          anyOf.some(({ required }) => required?.includes("cacheScope")),
      ),
      name,
    )
  }
})

test("member title completion is internal and carries only bounded text for one session", () => {
  const read = (path) => JSON.parse(readFileSync(new URL(`../../${path}`, import.meta.url), "utf8"))
  const name = "person_model_title_complete"
  const command = read("protocol/companion-commands.json").commands.find((item) => item.name === name)
  assert.ok(command, "member title command is missing")
  assert.equal(command.target, "service")
  assert.equal(command.capability, "service.internal")
  assert.equal(command.operation, "side-effect")
  assert.equal(command.idempotency, "required")
  assert.deepEqual(command.transports, ["internal"])
  const { commands } = read("crates/cognia-cli/assets/host-command-catalog.json")
  const { inputSchema, outputSchema } = commands.find((item) => item.name === name)
  const ajv = new Ajv2020({ strict: false })
  const accepts = ajv.compile(inputSchema)
  const request = { sessionId: "s1", provider: "fixture", model: "m1", prompt: "Generate a title" }
  assert.equal(accepts(request), true)
  assert.equal(accepts({ ...request, system: "Return only a title" }), true)
  for (const key of Object.keys(request)) {
    assert.equal(accepts({ ...request, [key]: undefined }), false, key)
    assert.equal(accepts({ ...request, [key]: "  " }), false, key)
    const limit = key === "prompt" ? 4096 : 512
    assert.equal(accepts({ ...request, [key]: "x".repeat(limit + 1) }), false, key)
  }
  for (const extra of [
    { orgId: "org" }, { endpoint: "http://localhost" }, { apiKey: "private" },
    { tools: [] }, { system: null }, { system: "x".repeat(4097) },
  ]) assert.equal(accepts({ ...request, ...extra }), false)
  const result = ajv.compile(outputSchema)
  assert.equal(result({ text: "A short title" }), true)
  assert.equal(result({ text: "title", secret: "private" }), false)
  assert.equal(result({ text: " " }), false)
  assert.equal(result({ text: "x".repeat(16_385) }), false)
})

test("member Gateway telemetry authority is a closed member-safe policy observation", () => {
  const response = JSON.parse(readFileSync(new URL("../../protocol/companion-response-schemas.json", import.meta.url), "utf8"))
  const validate = new Ajv2020({ strict: false }).compile(response.commands.person_agent_policy_get)
  const policy = { allowedAgents: [], defaultAgent: null, execution: "none" }
  const authority = { ownerAccountId: "pb_member", accountGeneration: 3, accountRequired: true }
  assert.equal(validate(policy), true, "older Hosts may omit the view")
  assert.equal(validate({ ...policy, gatewayTelemetry: null }), true)
  assert.equal(validate({ ...policy, gatewayTelemetry: authority }), true)
  for (const extra of [
    { ownerAccountId: "" }, { accountGeneration: -1 }, { accountRequired: false },
    { running: true }, { routeTickets: 4 }, { providerId: "operator" }, { secret: "private" },
  ]) assert.equal(validate({ ...policy, gatewayTelemetry: { ...authority, ...extra } }), false)
})

test("Lark authorization and bounded document HTTP remain closed internal host contracts", () => {
  const request = JSON.parse(readFileSync(new URL("../../protocol/companion-request-schemas.json", import.meta.url), "utf8"))
  const response = JSON.parse(readFileSync(new URL("../../protocol/companion-response-schemas.json", import.meta.url), "utf8"))
  const commands = JSON.parse(readFileSync(new URL("../../protocol/companion-commands.json", import.meta.url), "utf8")).commands
  for (const name of ["connectors_lark_user_auth", "connectors_bounded_http_request"]) {
    const command = commands.find((command) => command.name === name)
    assert.equal(command.target, "service")
    assert.equal(command.capability, "service.internal")
    assert.deepEqual(command.transports, ["internal"])
  }
  const ajv = new Ajv2020({ strict: false })
  const auth = ajv.compile(request.commands.connectors_lark_user_auth)
  const target = { adapterId: "lark", principal: "a1".repeat(32) }
  assert.equal(auth({ input: { ...target, action: "snapshot" } }), true)
  assert.equal(auth({ input: { action: "snapshot", adapterId: "lark" } }), false)
  assert.equal(auth({ input: { ...target, action: "snapshot", principal: "invalid" } }), false)
  assert.equal(auth({ input: { ...target, action: "snapshot", accessFingerprint: "private" } }), false)
  const authorize = { ...target, action: "authorize", accessToken: "a", refreshToken: "r" }
  assert.equal(auth({ input: authorize }), false)
  assert.equal(auth({ input: { ...authorize, expectedAuthorizationEpoch: "epoch" } }), false)
  assert.equal(auth({ input: { ...authorize, expectedAuthorizationEpoch: "epoch", pendingState: "pending" } }), true)
  const body = ajv.compile(request.commands.connectors_bounded_http_request)
  assert.equal(body({ req: { url: "https://example.com", method: "POST", body: "{}" }, maxResponseBytes: 1024 }), true)
  assert.equal(body({ req: { url: "https://example.com", method: "GET" }, maxResponseBytes: 0 }), false)
  assert.equal(body({ req: { url: "https://example.com", method: "GET" }, maxResponseBytes: 20 * 1024 * 1024 + 1 }), false)
  const state = ajv.compile(response.commands.connectors_lark_user_auth)
  const snapshot = { authorizationEpoch: "epoch", configured: true, accessToken: null, refreshToken: null, refreshRevision: null, accountLabel: null, scopes: [] }
  assert.equal(state(snapshot), true)
  assert.equal(state({ ...snapshot, accessFingerprint: "private" }), false)
})

test("the Host catalog validates browser actions, selections and download receipts", () => {
  const catalog = JSON.parse(
    readFileSync(new URL("../../crates/cognia-cli/assets/host-command-catalog.json", import.meta.url), "utf8"),
  )
  const ajv = new Ajv2020({ strict: false })
  const response = (name) => ajv.compile(catalog.commands.find((entry) => entry.name === name).outputSchema)
  const act = response("browser_act_at")
  const action = { ok: true, error: null, generation: 2 }
  const dialog = { type: "prompt", message: "Name", defaultValue: "" }
  assert.ok(act(action))
  assert.ok(act({ ...action, dialogPending: true, dialog }))
  assert.equal(act({ ...action, generation: "2" }), false)
  assert.equal(act({ ...action, dialogPending: true }), false)

  const select = response("browser_selection_for_ref")
  const selected = { ok: true, error: null, selection: { paneId: "local:page-1", tag: "a" } }
  assert.ok(select(selected))
  assert.ok(select({ ok: false, error: "Unknown or stale ref", selection: null }))
  assert.equal(select({ ...selected, selection: {} }), false)
  assert.equal(select({ ...selected, selection: null }), false)

  const save = response("browser_download_save")
  const saved = {
    id: "d", sessionId: "s", filename: "notes.txt", size: 12,
    backend: "remote", state: "saved", savedRelativePath: "files/notes.txt",
  }
  assert.ok(save(saved))
  assert.equal(save({ ...saved, state: "quarantined" }), false)
  assert.equal(save({ ...saved, quarantinePath: "/private" }), false)
  const remove = response("browser_download_delete")
  assert.ok(remove({ id: "d", deleted: true }))
  assert.equal(remove({ deleted: true }), false)
  assert.equal(remove({ id: "d", deleted: false }), false)
})

test("SSH host profile responses share the stored record shape including jump hops", () => {
  const catalog = JSON.parse(
    readFileSync(new URL("../../crates/cognia-cli/assets/host-command-catalog.json", import.meta.url), "utf8"),
  )
  const output = (name) => catalog.commands.find((entry) => entry.name === name).outputSchema
  const record = output("ssh_host_profiles_upsert")
  assert.deepEqual(output("ssh_host_profiles_list").items, record)
  const validate = new Ajv2020({ strict: false }).compile(record)
  const hop = { host: "host", port: 22, username: "member", authMethod: "agent" }
  const profile = { ...hop, id: "profile", name: "Host", updatedAt: 123, jumpChain: [hop] }
  assert.ok(validate(profile))
  assert.equal(validate({}), false)
  assert.equal(validate({ ...profile, port: 65536 }), false)
  assert.equal(validate({ ...profile, jumpChain: [{ host: "host" }] }), false)
})

test("SSH profile writes use the same fields on both planes and add the lease only for devices", () => {
  const { commands } = JSON.parse(
    readFileSync(new URL("../../crates/cognia-cli/assets/host-command-catalog.json", import.meta.url), "utf8"),
  )
  const device = JSON.parse(
    readFileSync(new URL("../../crates/cognia-headless-contract/assets/device-plane-overrides.json", import.meta.url), "utf8"),
  )
  const profile = { id: "p", name: "Profile", host: "host", port: 22, username: "member", authMethod: "agent" }
  for (const [name, valid, invalid] of [
    ["ssh_host_profiles_upsert", { profile }, { profile: { ...profile, port: 0 } }],
    ["ssh_host_profiles_delete", { id: "p" }, { id: "" }],
  ]) {
    const ajv = new Ajv2020({ strict: false })
    const local = ajv.compile(commands.find((entry) => entry.name === name).inputSchema)
    const paired = ajv.compile(device.commands[name].inputSchema)
    assert.ok(local(valid))
    assert.equal(local({ ...valid, adminLease: "lease" }), false)
    assert.equal(local(invalid), false)
    assert.ok(paired({ ...valid, adminLease: "lease" }))
    assert.equal(paired({ ...invalid, adminLease: "lease" }), false)
  }
})

test("a device can send the approval that an interactive command needs", () => {
  const read = (file) => JSON.parse(readFileSync(new URL(`../../${file}`, import.meta.url), "utf8"))
  const interactive = read("protocol/companion-commands.json").commands.filter(
    ({ approval }) => approval === "interactive",
  )
  const base = new Map(
    read("crates/cognia-cli/assets/host-command-catalog.json").commands.map((entry) => [entry.name, entry]),
  )
  const device = read("crates/cognia-headless-contract/assets/device-plane-overrides.json").commands
  const admits = (schema) => {
    const branches = schema.oneOf ?? schema.anyOf ?? schema.allOf
    if (branches) return branches.every(admits)
    return schema.properties?.adminLease !== undefined || schema.additionalProperties !== false
  }
  assert.deepEqual(
    interactive.flatMap(({ name }) => {
      const schema = (device[name] ?? base.get(name))?.inputSchema
      return !schema || admits(schema) ? [] : [name]
    }),
    // It issues the approval, so it cannot ask for one.
    ["host_admin_lease_issue"],
  )

  const validate = (name) => new Ajv2020({ strict: false }).compile(device[name].inputSchema)
  const change = validate("discovery_mutate")
  const adding = { op: "add_prepare", pluginId: "acme", declarationId: "cli", locale: "en" }
  assert.ok(change({ ...adding, adminLease: "lease" }))
  assert.equal(change(adding), false)
  assert.equal(change({ ...adding, adminLease: "lease", path: "/bin/sh" }), false)
  assert.ok(change({ op: "remove", pluginId: "acme", endpointId: "one", adminLease: "lease" }))
  assert.ok(
    validate("mcp_sign_in")({ op: "cancel", attemptId: "attempt", adminLease: "lease" }),
  )
  const move = { agentId: "agent", taskId: "task", to: "paused" }
  assert.ok(validate("agent_task_move")({ ...move, adminLease: "lease" }))
  assert.equal(validate("agent_task_move")(move), false)
  // A verdict names the attempt it is about.
  const verdict = { ...move, to: "failed", attemptId: "attempt", reason: "Wrong", adminLease: "lease" }
  assert.ok(validate("agent_task_move")(verdict))
  // So does going on from one, with how.
  const rework = { ...verdict, to: "in_progress", continuation: "rework" }
  assert.ok(validate("agent_task_move")(rework))
  assert.equal(validate("agent_task_move")({ ...rework, continuation: "restart" }), false)
  const message = { agentId: "agent", taskId: "task", text: "Skip it", adminLease: "lease" }
  assert.ok(validate("agent_task_comment")({ ...message, sendTo: "agent" }))
  assert.equal(validate("agent_task_comment")({ ...message, sendTo: "everyone" }), false)
})

test("Bot mutation results distinguish a projected installation from a removal receipt", () => {
  const { commands } = JSON.parse(
    readFileSync(new URL("../../crates/cognia-cli/assets/host-command-catalog.json", import.meta.url), "utf8"),
  )
  const schema = commands.find((entry) => entry.name === "bot_installation_mutate").outputSchema
  const valid = new Ajv2020({ strict: false }).compile(schema)
  const row = {
    id: "b", definitionId: "d", definitionSource: "local", pinnedVersion: "1",
    scope: { kind: "account" }, status: "enabled", createdAt: 2, updatedAt: 3,
    config: {}, credentialBindings: {}, syncedFromHost: true,
  }
  assert.ok(valid(row))
  assert.ok(valid({ id: "b", removed: true }))
  assert.equal(valid({ id: "b" }), false)
  assert.equal(valid({ ...row, credentialBindings: { slot: {} } }), false)
})

test("WASM calls accept a generation-scoped execution and its cancellation", () => {
  const { commands } = JSON.parse(
    readFileSync(new URL("../../crates/cognia-cli/assets/host-command-catalog.json", import.meta.url), "utf8"),
  )
  const schema = commands.find((entry) => entry.name === "plugin_wasm_call").inputSchema
  const valid = new Ajv2020({ strict: false }).compile(schema)
  const call = { pluginId: "p", exportName: "run", payloadJson: "null", generation: "g" }
  assert.ok(valid(call))
  assert.ok(valid({ ...call, execution: { id: "job" } }))
  assert.ok(valid({ ...call, execution: { id: "job", cancel: true } }))
  for (const execution of [{}, { id: "" }, { id: "job", cancel: "true" }, { id: "job", generation: "other" }]) {
    assert.equal(valid({ ...call, execution }), false)
  }
})

test("desktop diagnostics, data transfers, imports and toolbar IPC stay local", () => {
  const { commands } = JSON.parse(
    readFileSync(new URL("../../protocol/companion-commands.json", import.meta.url), "utf8"),
  )
  const { groups } = JSON.parse(
    readFileSync(new URL("../../protocol/headless-command-dispositions.json", import.meta.url), "utf8"),
  )
  const remote = JSON.parse(
    readFileSync(new URL("../../crates/cognia-cli/assets/host-command-catalog.json", import.meta.url), "utf8"),
  )
  for (const name of [
    "autostart_effective_status", "power_assertion_status",
    "desktop_hot_backup_create", "desktop_hot_backup_verify", "desktop_hot_backup_restore",
    "opencode_sessions_list", "opencode_sessions_read_by_ids", "session_resume_cwd_exists",
    "selection_toolbar_action_result", "selection_toolbar_control",
    "team_files_download_open", "team_files_download_write_chunk", "team_files_download_reset",
    "team_files_download_commit", "team_files_download_abort",
  ]) {
    const command = commands.find((entry) => entry.name === name)
    assert.equal(command?.target, "client", name)
    assert.equal(command.capability, "client.local", name)
    assert.deepEqual(command.transports, ["internal"], name)
    assert.equal(groups.find((group) => group.commands.includes(name))?.disposition, "local-only", name)
    assert.equal(remote.commands.some((entry) => entry.name === name), false, name)
  }
})

test("managed desktops keep human leases and closed payloads on the device plane", () => {
  const request = JSON.parse(readFileSync(new URL("../../protocol/companion-request-schemas.json", import.meta.url), "utf8"))
  const commands = JSON.parse(readFileSync(new URL("../../protocol/companion-commands.json", import.meta.url), "utf8")).commands
  const validate = new Ajv2020({ strict: false }).compile(request.commands.managed_desktop_authorize)
  const body = { providerConfigId: "e2b", quoteId: "quote", action: "create", adminLease: "lease" }
  assert.equal(validate(body), true)
  for (const extra of [{ ownerPrincipalId: "other" }, { confirmed: true }, { action: "smoke" }]) {
    assert.equal(validate({ ...body, ...extra }), false)
  }
  for (const suffix of ["authorize", "prepare_template", "create", "connect", "delete"]) {
    const command = commands.find((c) => c.name === `managed_desktop_${suffix}`)
    assert.equal(command.approval, "interactive")
    assert.equal(command.capability, "host.admin")
    assert.equal(classifyHostCommand(command.name), "automation")
  }
  assert.equal(commands.some((c) => c.name.includes("managed_desktop_smoke")), false)
})

test("managed desktop responses declare isolation and egress attestations", () => {
  const catalog = JSON.parse(readFileSync(new URL("../../protocol/companion-response-schemas.json", import.meta.url), "utf8"))
  const summary = catalog.$defs.ManagedDesktopConfigSummary
  for (const key of ["isolationTier", "egressTier", "egressEnforcement"]) {
    assert.ok(summary.required.includes(key))
    assert.equal(summary.properties[key].type, "string")
  }
  assert.deepEqual(summary.properties.egressTier.enum, ["off", "on", "allowlist"])
})

test("managed desktop control uses fenced closed requests and private frame responses", () => {
  const request = JSON.parse(readFileSync(new URL("../../protocol/companion-request-schemas.json", import.meta.url), "utf8"))
  const response = JSON.parse(readFileSync(new URL("../../protocol/companion-response-schemas.json", import.meta.url), "utf8"))
  const commands = JSON.parse(readFileSync(new URL("../../protocol/companion-commands.json", import.meta.url), "utf8")).commands
  const ajv = new Ajv2020({ strict: false })
  const base = { desktopId: "desktop-1", generation: 1 }
  for (const suffix of ["status", "frame", "acquire", "renew", "release", "input"]) {
    const name = `managed_desktop_control_${suffix}`
    const command = commands.find((c) => c.name === name)
    assert.ok(command, name)
    assert.equal(command.capability, ["status", "frame"].includes(suffix) ? "host.observe" : "host.admin")
    assert.equal(classifyHostCommand(name), "automation")
    assert.equal(request.commands[name].additionalProperties, false)
  }
  const acquire = ajv.compile(request.commands.managed_desktop_control_acquire)
  assert.equal(acquire({ ...base, takeover: true }), true)
  assert.equal(acquire({ ...base, takeover: true, principal: "other" }), false)
  const input = ajv.compile(request.commands.managed_desktop_control_input)
  const action = { ...base, token: "lease", fence: 2, frameId: "frame", point: { x: 2, y: 3 }, action: { kind: "click" } }
  assert.equal(input(action), true)
  assert.equal(input({ ...action, action: { kind: "drag", to: { x: 3, y: 4 }, opts: { durationMs: 2000, steps: 60 } } }), true)
  for (const invalidAction of [
    { kind: "drag", to: { x: 3, y: 4 }, opts: { durationMs: 2001 } },
    { kind: "drag", to: { x: 3, y: 4 }, opts: { steps: 61 } },
    { kind: "pressKey", chord: "x".repeat(257) },
    { kind: "setValue", value: "unsupported" },
  ]) assert.equal(input({ ...action, action: invalidAction }), false)
  for (const extra of [{ fence: 0 }, { frameId: "" }, { ownerPrincipalId: "other" }, { action: { kind: "click", confirmed: true } }, { action: { kind: "typeText", text: "x".repeat(4097) } }]) {
    assert.equal(input({ ...action, ...extra }), false)
  }
  const frame = response.$defs.ManagedDesktopControlFrame
  assert.equal(frame.additionalProperties, false)
  assert.deepEqual(frame.required, ["frameId", "fence", "expiresAt", "screenshot"])
  assert.ok(!JSON.stringify(frame).includes("endpoint"))
  const validateFrame = ajv.compile(frame)
  const shot = { bytes: "png", width: 1, height: 1, capturedAt: 1, format: "png" }
  const observed = { frameId: "frame", fence: 0, expiresAt: 10, screenshot: shot }
  assert.equal(validateFrame(observed), true)
  assert.equal(validateFrame({ ...observed, endpoint: "https://provider" }), false)
  assert.equal(validateFrame({ ...observed, screenshot: { ...shot, trafficToken: "secret" } }), false)
  assert.ok(response.$defs.ManagedDesktopConfigSummary.required.includes("guiQualified"))
})

test("HostState submit admits the current closed action envelope on both API planes", () => {
  const inspected = inspectCommittedContract()
  const action = {
    channel: "cognia://target/tauri/sessions/s1",
    accountId: "local_acct_a",
    runtimeTargetId: "tauri",
    hostId: "host-1",
    hostGeneration: 1,
    sessionId: "s1",
    clientId: "browser",
    clientSeq: 1,
    actionId: "action-1",
    baseRevision: 0,
    createdAt: 1,
    action: { kind: "draft.replace", text: "", attachments: [] },
  }
  const body = { accountId: action.accountId, runtimeTargetId: action.runtimeTargetId, actions: [action] }
  const committed = JSON.parse(readFileSync(new URL("../../protocol/companion-request-schemas.json", import.meta.url), "utf8"))
  // The device plane is interactive: the outbound queue attaches the step-up
  // lease (lib/queue/outbound-approval.ts); the loopback service plane is exempt.
  const planes = [
    [committed.commands.host_state_submit, body],
    [inspected.desiredPublicSpec.paths["/api/_rpc/host_state_submit"].post.requestBody.content["application/json"].schema, { ...body, adminLease: "lease" }],
    [inspected.desiredHeadlessSpec.paths["/internal/_rpc/host_state_submit"].post.requestBody.content["application/json"].schema, body],
  ]
  for (const [schema, admitted] of planes) {
    const validate = new Ajv2020({ strict: false }).compile(schema)
    assert.equal(validate(admitted), true, JSON.stringify(validate.errors))
    assert.equal(validate({ ...admitted, actions: [{ ...action, protocolVersion: 1 }] }), false)
    for (const key of ["channel", "accountId", "runtimeTargetId", "hostId", "hostGeneration", "clientId", "clientSeq", "actionId", "createdAt", "action"]) {
      const missing = { ...action }
      delete missing[key]
      assert.equal(validate({ ...admitted, actions: [missing] }), false, key)
    }
  }
})

test("Headless notifications admit the native bounded source field", () => {
  const inspected = inspectCommittedContract()
  const schema = inspected.desiredHeadlessSpec.paths["/internal/_rpc/remote_notification_publish"].post.requestBody.content["application/json"].schema
  const validate = new Ajv2020({ strict: false }).compile(schema)
  const body = { id: "notification-1", title: "Bot failed", body: "Inspect the retained result.", level: "error", href: "/bots" }
  for (const source of [undefined, "scheduler", "bot:github-devin", "x".repeat(64)]) {
    assert.equal(validate({ ...body, ...(source ? { source } : {}) }), true, JSON.stringify(validate.errors))
  }
  for (const source of ["", "x".repeat(65), "bad source", "../other", null]) {
    assert.equal(validate({ ...body, source }), false)
  }
})

test("IM relay admits transcript provenance on both protocol planes", () => {
  const inspected = inspectCommittedContract()
  const schemas = [
    JSON.parse(readFileSync(new URL("../../protocol/companion-request-schemas.json", import.meta.url), "utf8")).commands.connector_enqueue_outbound,
    inspected.desiredHeadlessSpec.paths["/internal/_rpc/connector_enqueue_outbound"].post.requestBody.content["application/json"].schema,
  ]
  const body = {
    adapterId: "adapter", conversationKey: "telegram:adapter:chat", sessionId: "session", clientMessageId: "message",
    request: { conversationRef: { platform: "telegram", adapterId: "adapter" }, segments: [{ type: "text", text: "reply" }], metadata: { idempotencyKey: "once" } },
  }
  const metadata = { replyTo: { messageId: "parent", preview: "earlier", platformMessageId: "remote" }, templateRun: { templateId: "template", version: "1", text: "reply", params: {} } }
  for (const schema of schemas) {
    const validate = new Ajv2020({ strict: false }).compile(schema)
    for (const messageMetadata of [undefined, {}, metadata, { replyTo: metadata.replyTo }, { templateRun: metadata.templateRun }]) {
      assert.equal(validate({ ...body, ...(messageMetadata ? { messageMetadata } : {}) }), true, JSON.stringify(validate.errors))
    }
    for (const messageMetadata of [null, [], { unknown: true }, { replyTo: {} }, { templateRun: {} }]) {
      assert.equal(validate({ ...body, messageMetadata }), false)
    }
  }
})

test("paired recovery can request confirmed run receipts without provisional starts", () => {
  const { commands } = JSON.parse(
    readFileSync(new URL("../../crates/cognia-cli/assets/host-command-catalog.json", import.meta.url), "utf8"),
  )
  const schema = commands.find((entry) => entry.name === "scheduled_task_get_run").inputSchema
  const validate = new Ajv2020({ strict: false }).compile(schema)
  assert.equal(validate({ runId: "manual" }), true)
  assert.equal(validate({ runId: "manual", receiptOnly: true }), true, JSON.stringify(validate.errors))
  assert.equal(validate({ runId: "manual", receiptOnly: "true" }), false)
})

test("scheduled actions require a complete version when a target is supplied", () => {
  const { commands } = JSON.parse(
    readFileSync(new URL("../../crates/cognia-cli/assets/host-command-catalog.json", import.meta.url), "utf8"),
  )
  const target = {
    taskId: "a",
    expectedCreatedAt: "2026-01-01T00:00:00.000Z",
    expectedUpdatedAt: "2026-01-02T00:00:00.000Z",
    expectedDefinitionRevision: null,
  }
  for (const verb of ["run_now", "delete", "pause", "resume"]) {
    const schema = commands.find((entry) => entry.name === "scheduled_task_" + verb).inputSchema
    const validate = new Ajv2020({ strict: false, validateFormats: false }).compile(schema)
    const action = { target }
    assert.ok(validate(action), JSON.stringify(validate.errors))
    assert.equal(validate({ taskId: "a" }), true)
    assert.equal(validate({ taskId: "b", target }), false)
    assert.equal(validate({}), false)
    assert.equal(validate({ target: { ...target, taskId: "" } }), false)
    assert.equal(validate({ ...action, target: { ...target, expectedCreatedAt: undefined } }), false)
    assert.equal(validate({ ...action, target: { ...target, expectedUpdatedAt: 0 } }), false)
    assert.equal(validate({ ...action, target: { ...target, expectedDefinitionRevision: "b" } }), true)
    const reviewed = { ...target, expectedNextRunAt: null, expectedManualException: { limit: true, once: false } }
    assert.equal(validate({ target: reviewed }), verb === "run_now")
    assert.equal(validate({ target: { ...reviewed, expectedManualException: null } }), verb === "run_now")
    assert.equal(validate({ target: { ...reviewed, expectedManualException: { once: true } } }), false)
  }
})

test("paired tasks bind edits to a definition and slot edits to the selected instant", () => {
  const { commands } = JSON.parse(
    readFileSync(new URL("../../crates/cognia-cli/assets/host-command-catalog.json", import.meta.url), "utf8"),
  )
  const target = {
    taskId: "a",
    expectedCreatedAt: "2026-01-01T00:00:00.000Z",
    expectedUpdatedAt: "2026-01-02T00:00:00.000Z",
    expectedDefinitionRevision: "current",
  }
  for (const [verb, payload] of [
    ["update", { input: { name: "renamed" } }],
    ["skip_next", {}],
    ["reschedule_next", { runAt: "2030-01-05T00:00:00.000Z" }],
  ]) {
    const schema = commands.find((entry) => entry.name === "scheduled_task_" + verb).inputSchema
    const validate = new Ajv2020({ strict: false, validateFormats: false }).compile(schema)
    const reviewed = verb === "update" ? target : { ...target, expectedNextRunAt: "2030-01-04T00:00:00.000Z" }
    assert.ok(validate({ ...payload, target: reviewed }), JSON.stringify(validate.errors))
    assert.ok(validate({ ...payload, taskId: "a" }))
    assert.equal(validate({ ...payload, target }), verb === "update")
    assert.equal(validate({ ...payload, target: reviewed, taskId: "a" }), false)
    assert.equal(validate({ ...payload, target: { ...reviewed, expectedDefinitionRevision: undefined } }), false)
  }
})

test("paired run actions accept either complete legacy IDs or one versioned target", () => {
  const schemas = buildCompanionRequestSchemaContracts()
  const ajv = new Ajv2020({ strict: false })
  const target = { taskId: "task", runId: "manual", expectedRunRevision: "first" }
  for (const action of ["cancel_bound_run", "resend_notification"]) {
    const validate = ajv.compile(schemas.get("scheduled_task_" + action))
    const flags = action === "resend_notification" ? { failedOnly: false } : {}
    assert.ok(validate({ ...flags, target }), JSON.stringify(validate.errors))
    assert.ok(validate({ ...flags, runId: "manual", taskId: "task" }))
    assert.equal(validate({ ...flags, runId: "manual" }), action === "resend_notification")
    for (const invalid of [
      {}, { taskId: "task" }, target, { target, runId: "manual" }, { target, taskId: "task" },
      { target: { ...target, expectedRunRevision: "" } },
      { target: { ...target, expectedRunRevision: undefined } },
      { target: { ...target, taskId: undefined } },
      { target: { ...target, runId: undefined } },
      { target: { ...target, unknown: true } },
    ]) {
      assert.equal(validate({ ...flags, ...invalid }), false, JSON.stringify(invalid))
    }
  }
  assert.equal(ajv.compile(schemas.get("scheduled_task_cancel_run"))({ runId: "manual", target }), false)
  const overrides = JSON.parse(
    readFileSync(new URL("../../crates/cognia-headless-contract/assets/device-plane-overrides.json", import.meta.url), "utf8"),
  )
  const resend = ajv.compile(overrides.commands.scheduled_task_resend_notification.inputSchema)
  assert.equal(resend({ target }), false)
  assert.ok(resend({ target, adminLease: "lease" }), JSON.stringify(resend.errors))
  assert.equal(resend({ target, adminLease: "lease", runId: "manual" }), false)
})

test("scheduled task take-back can request a confirmed stop through the leased device contract", () => {
  const overrides = JSON.parse(
    readFileSync(new URL("../../crates/cognia-headless-contract/assets/device-plane-overrides.json", import.meta.url), "utf8"),
  )
  const schema = overrides.commands.scheduled_task_delete.inputSchema
  const validate = new Ajv2020({ strict: false }).compile(schema)
  const request = { taskId: "task-1", adminLease: "lease" }
  const expectedRunStats = { runCount: 3, successCount: 2, failureCount: 1 }
  assert.equal(validate({ ...request, confirmStop: true, expectedRunStats }), true, JSON.stringify(validate.errors))
  const target = { taskId: request.taskId, expectedDefinitionRevision: "read", expectedCreatedAt: "2030-01-01T00:00:00.000Z", expectedUpdatedAt: "2030-01-01T00:00:00.000Z", expectedNextRunAt: "2030-01-02T00:00:00.000Z" }
  assert.equal(validate({ adminLease: request.adminLease, target, confirmStop: true, expectedRunStats }), true, JSON.stringify(validate.errors))
  assert.equal(validate({ ...request, target }), false)
  assert.equal(validate({ ...request, expectedRunStats: { runCount: 3 } }), false)
  assert.equal(validate({ ...request, expectedRunStats: { ...expectedRunStats, successCount: -1 } }), false)
  assert.equal(validate({ ...request, confirmStop: true }), true, JSON.stringify(validate.errors))
  assert.equal(validate(request), true)
  assert.equal(validate({ ...request, confirmStop: false }), false)
  assert.equal(validate({ ...request, confirmStop: "true" }), false)
  assert.equal(validate({ taskId: "task-1", confirmStop: true }), false)
  assert.equal(validate({ ...request, extra: true }), false)
})

test("scheduler response contracts admit every persisted task type", () => {
  const source = readFileSync(new URL("../../packages/plugin-contract/src/types/scheduler/index.ts", import.meta.url), "utf8")
  const union = source.split("export type ScheduledTaskType =")[1].split(/\nexport /)[0]
  const types = [...union.matchAll(/^\s*\| "([^"]+)"/gm)].map((match) => match[1])
  const catalog = JSON.parse(
    readFileSync(new URL("../../protocol/companion-response-schemas.json", import.meta.url), "utf8"),
  )
  assert.deepEqual([...catalog.$defs.ScheduledTaskType.enum].sort(), [...types].sort())
  const request = buildCompanionRequestSchemaContracts().get("scheduled_task_create")
  assert.deepEqual([...request.properties.input.properties.type.enum].sort(), [...types].sort())
})

import {
  buildHeadlessAsyncApi,
  buildHostCommandCatalog,
  classifyHostCommand,
  hostResourceForCommand,
  classifyCommands,
  collectRuntimeRoutes,
  ensureOperationPathParameters,
  extractCommandArgumentSchemas,
  extractRuntimeRoutes,
  inspectCommittedContract,
  pagingDeclarationErrors,
  scopeEmbeddedSchemaReferences,
  reconcileRpcPaths,
  validateCommandCoverage,
  validateRouteContract,
  removeUnusedPublicComponents,
} from "./gen-companion-api.mjs"

test("a pagination declaration has to be one a caller can follow", () => {
  const takes = (...names) => ({
    type: "object",
    properties: Object.fromEntries(names.map((name) => [name, { type: "string" }])),
  })
  const page = {
    type: "object",
    properties: { items: { type: "array" }, nextPageToken: { type: "string" } },
  }
  const refusal = { type: "object", properties: { ok: { const: false } } }
  const errors = (pagination, inputSchema, outputSchema) =>
    pagingDeclarationErrors(
      { commands: [{ name: "demo_list", pagination }] },
      { commands: [{ name: "demo_list", inputSchema, outputSchema }] }
    )
  assert.deepEqual(errors("page-token", takes("pageToken"), page), [])
  assert.deepEqual(errors("page-token", takes("pageToken"), { oneOf: [page, refusal] }), [])
  assert.deepEqual(errors("none", takes(), { type: "array" }), [])
  // A list that answers everything, one whose result was never updated, and a
  // command with no published schema at all.
  assert.match(errors("page-token", takes(), { type: "array" })[0], /declares page-token/)
  assert.match(
    errors("page-token", takes("pageToken"), takes("runs"))[0],
    /demo_list declares page-token/
  )
  assert.match(
    pagingDeclarationErrors(
      { commands: [{ name: "island_list", pagination: "page-token" }] },
      { commands: [] }
    )[0],
    /island_list declares page-token/
  )
  assert.match(errors("none", takes("pageToken"), page)[0], /pages by pageToken but declares "none"/)
})

test("public components retain reachable schemas and compatibility aliases only", () => {
  const spec = {
    paths: { "/example": { get: { responses: { 200: { $ref: "#/components/responses/Used" } } } } },
    components: {
      responses: { Used: { schema: { $ref: "#/components/schemas/Used" } }, Unused: {} },
      schemas: {
        Used: { properties: { child: { $ref: "#/components/schemas/Child" } } },
        Child: { type: "string" },
        LegacyAlias: { $ref: "#/components/schemas/Used" },
        Unused: { properties: { orphan: { $ref: "#/components/schemas/Orphan" } } },
        Orphan: { type: "string" },
      },
    },
  }
  removeUnusedPublicComponents(spec)
  assert.deepEqual(Object.keys(spec.components.schemas), ["Used", "Child", "LegacyAlias"])
  assert.deepEqual(Object.keys(spec.components.responses), ["Used"])
})

test("authentication discovery is public and documents pre-auth throttling", () => {
  const operation = inspectCommittedContract().desiredPublicSpec.paths["/api/auth/config"].get
  assert.deepEqual(operation.security, [])
  assert.ok(operation.responses[429])
  assert.ok(!operation.parameters?.some((parameter) => parameter.$ref === "#/components/parameters/DpopProof"))
})

test("host actions retain their discriminator and extensible intent payloads", () => {
  const inspected = inspectCommittedContract()
  for (const [spec, prefix] of [[inspected.desiredPublicSpec, "/api"], [inspected.desiredHeadlessSpec, "/internal"]]) {
    const schema = spec.paths[`${prefix}/_rpc/host_state_submit`].post.requestBody.content["application/json"].schema.properties.actions.items.properties.action
    const validate = new Ajv2020({ strict: false }).compile(schema)
    assert.ok(validate({ kind: "draft.replace", text: "draft", attachments: [] }))
    assert.ok(validate({ kind: "turn.abort" }))
    assert.equal(validate({}), false)
    assert.equal(validate({ kind: 42 }), false)
    if (schema.example) assert.ok(validate(schema.example))
  }
})

test("WebSocket send accepts exactly one text or binary payload", () => {
  const schema = inspectCommittedContract().desiredHeadlessSpec.paths["/internal/_rpc/connectors_ws_send"].post.requestBody.content["application/json"].schema
  const validate = new Ajv2020({ strict: false }).compile(schema)
  for (const payload of [{ data: "hello" }, { data: "" }, { binary: [] }, { binary: [0, 255] }]) {
    assert.ok(validate({ handleId: "handle", ...payload }), JSON.stringify(validate.errors))
  }
  for (const payload of [{}, { data: "", binary: [] }, { data: null }, { binary: [256] }]) {
    assert.equal(validate({ handleId: "handle", ...payload }), false)
  }
})

test("published recursive schemas retain local scope without changing runtime schemas", () => {
  const schema = {
    $defs: { json: { anyOf: [{ type: "string" }, { type: "array", items: { $ref: "#/$defs/json" } }] } },
    $ref: "#/$defs/json",
  }
  const input = { paths: { "/api/~example": { schema } } }
  const published = scopeEmbeddedSchemaReferences(input)
  const ref = "#/paths/~1api~1~0example/schema/$defs/json"
  assert.equal(published.paths["/api/~example"].schema.$ref, ref)
  assert.equal(published.paths["/api/~example"].schema.$defs.json.anyOf[1].items.$ref, ref)
  assert.equal(schema.$ref, "#/$defs/json")
  const validate = new Ajv2020({ strict: false }).compile({ ...published, $ref: ref })
  assert.ok(validate(["text", ["nested"]]))
  assert.equal(validate([42]), false)
})

test("GitHub plugin installs preserve explicit deferred activation on both API planes", () => {
  const inspected = inspectCommittedContract()
  for (const [spec, prefix] of [[inspected.desiredPublicSpec, "/api"], [inspected.desiredHeadlessSpec, "/internal"]]) {
    const schema = spec.paths[`${prefix}/_rpc/plugin_install_from_github`].post.requestBody.content["application/json"].schema
    const validate = new Ajv2020({ strict: false }).compile(schema)
    // A device proves its approval with an admin lease; the service token needs none.
    const base = { repo: "example/plugin", ...(prefix === "/api" ? { adminLease: "lease" } : {}) }
    assert.ok(validate({ ...base, deferCommit: true }))
    assert.ok(validate({ ...base, deferCommit: false }))
    assert.ok(validate({ ...base, generatedFiles: { "plugin.json": "{}" } }))
    assert.ok(validate({ ...base, trustFrontend: true }))
    assert.equal(validate({ ...base, trustFrontend: "true" }), false)
    assert.ok(validate(base))
    assert.equal(validate({ ...base, deferCommit: "true" }), false)
    assert.equal(validate({ repo: "example/plugin" }), prefix !== "/api")
  }
})

test("classifies host commands into one stable domain", () => {
  assert.equal(classifyHostCommand("session_list"), "sessions")
  assert.equal(classifyHostCommand("agent_task_start"), "agents")
  assert.equal(classifyHostCommand("task_workspace_get"), "tasks")
  assert.equal(classifyHostCommand("issue_apply_action"), "tasks")
  assert.equal(classifyHostCommand("workflow_create"), "automation")
  assert.equal(classifyHostCommand("connectors_health"), "connectors")
  assert.equal(classifyHostCommand("plugin_list"), "extensions")
  assert.equal(classifyHostCommand("memory_search"), "knowledge")
  assert.equal(classifyHostCommand("git_status"), "development")
  assert.equal(classifyHostCommand("sandbox_snapshot_create"), "development")
  assert.equal(classifyHostCommand("sandbox_snapshot_list"), "development")
  assert.equal(classifyHostCommand("sandbox_preview_create"), "development")
  assert.equal(classifyHostCommand("host_capabilities"), "system")
  assert.equal(classifyHostCommand("video_analyze"), "development")
  assert.equal(classifyHostCommand("plugin_media_export_video"), "development")
  assert.throws(() => classifyHostCommand("unclassified_future_command"), /exactly one/)
})

test("derives stable resources without copying the RPC tree", () => {
  assert.equal(hostResourceForCommand("task_workspace_get"), "task-workspaces")
  assert.equal(hostResourceForCommand("plugin_python_call"), "plugin-python")
  assert.equal(hostResourceForCommand("provider_catalog_search"), "provider-catalog")
  assert.equal(hostResourceForCommand("git_status"), "git")
  assert.equal(hostResourceForCommand("fs_list_workspace_dir"), "workspace-files")
  assert.equal(hostResourceForCommand("remote_notification_publish"), "notifications")
  assert.equal(hostResourceForCommand("project_environment_execute"), "project-environments")
  assert.equal(hostResourceForCommand("sandbox_snapshot_fork"), "sandbox-snapshots")
  assert.equal(hostResourceForCommand("sandbox_preview_open"), "sandbox-previews")
  assert.equal(hostResourceForCommand("video_get_info"), "media")
  assert.equal(hostResourceForCommand("plugin_media_read_chunk"), "media")
})

test("media requests preserve the native contract and bound binary transfer chunks", () => {
  const schemas = buildCompanionRequestSchemaContracts()
  const ajv = new Ajv2020()
  const frame = ajv.compile(schemas.get("plugin_media_get_video_frame"))
  for (const format of [undefined, "rgba", "png"]) {
    assert.equal(frame({ sourceToken: "source", time: 0, ...(format ? { format } : {}) }), true)
  }
  assert.equal(frame({ sourceToken: "source", time: 0, format: "jpeg" }), false)
  const sheet = { fps: 24, frameCount: 24, maxEdge: 256, format: "webp" }
  assert.equal(frame({ sourceToken: "source", time: 0, animationSheet: sheet }), true)
  assert.equal(frame({ sourceToken: "source", time: 0, animationSheet: { ...sheet, format: "gif" } }), false)
  assert.equal(frame({ sourceToken: "source", time: 0, animationSheet: { ...sheet, extra: 1 } }), false)
  const analysisFrame = ajv.compile(schemas.get("plugin_media_read_analysis_frame"))
  assert.equal(analysisFrame({ outputDirectory: "/owned/analysis", path: "/owned/analysis/frame.png" }), true)
  assert.equal(analysisFrame({ path: "/owned/analysis/frame.png" }), false)
  assert.equal(analysisFrame({ outputDirectory: "/owned/analysis", path: "" }), false)
  const chunk = ajv.compile(schemas.get("plugin_media_read_chunk"))
  assert.equal(chunk({ transferId: "owned-transfer", offset: 0 }), true)
  assert.equal(chunk({ transferId: "owned-transfer", offset: 65_536, length: 65_536 }), true)
  assert.equal(chunk({ transferId: "owned-transfer", offset: 0, length: 65_536, encoding: "base64" }), true)
  assert.equal(chunk({ transferId: "owned-transfer", offset: 0, encoding: "hex" }), false)
  for (const invalid of [
    { transferId: "", offset: 0 },
    { transferId: "owned-transfer", offset: -1 },
    { transferId: "owned-transfer", offset: 0, length: 65_537 },
    { transferId: "owned-transfer", offset: 0, length: 0 },
  ]) assert.equal(chunk(invalid), false)
  const clip = { sourceToken: "source", startTime: 0, endTime: 1, volume: 1, playbackSpeed: 1 }
  const render = ajv.compile(schemas.get("plugin_media_export_video"))
  const request = {
    clips: [clip],
    options: { format: "mp4", resolution: "720p", fps: 30, quality: "high" },
    destinationPath: "/workspace/output.mp4",
    overwrite: false,
  }
  assert.equal(render(request), true)
  assert.equal(render({ ...request, clips: [] }), false)
  assert.equal(render({ ...request, clips: Array.from({ length: 65 }, () => clip) }), false)
  assert.equal(render({ ...request, arbitraryPath: "/outside" }), false)
})

test("media publishes bounded binary handles and chunk responses rather than oversized JSON", () => {
  const catalog = JSON.parse(readFileSync(
    new URL("../../protocol/companion-response-schemas.json", import.meta.url), "utf8",
  ))
  const ajv = new Ajv2020()
  for (const name of ["plugin_media_get_video_frame", "plugin_media_export_video", "plugin_media_read_analysis_frame"]) {
    const validate = ajv.compile({ ...catalog.commands[name], $defs: catalog.$defs })
    assert.equal(validate({ transferId: "owned-transfer", byteLength: 128 * 1024 * 1024 }), true)
    assert.equal(validate({ transferId: "owned-transfer", byteLength: 3, chunkEncoding: "base64" }), true)
    assert.equal(validate({ transferId: "owned-transfer", byteLength: 128 * 1024 * 1024 + 1 }), false)
    assert.equal(validate([0, 1, 2]), false)
  }
  const chunk = ajv.compile(catalog.commands.plugin_media_read_chunk)
  assert.equal(chunk([0, 255]), true)
  assert.equal(chunk([256]), false)
  assert.equal(chunk(Array(65_537).fill(0)), false)
  assert.equal(chunk("AQID"), true)
  assert.equal(chunk("!@#$"), false)
  assert.equal(chunk(Buffer.alloc(65_537).toString("base64") + "AAAA"), false)
})

test("media grants distinguish observation from confined processing without administrative leases", () => {
  const catalog = JSON.parse(readFileSync(
    new URL("../../protocol/companion-commands.json", import.meta.url), "utf8",
  ))
  const writes = new Set([
    "plugin_media_concatenate_videos", "plugin_media_export_video", "video_analyze",
    "video_trim", "video_cleanup_analysis",
  ])
  const commands = catalog.commands.filter(({ name }) => name.startsWith("plugin_media_") || name.startsWith("video_"))
  assert.equal(commands.length, 12)
  for (const command of commands) {
    assert.equal(command.target, "execution")
    assert.deepEqual(command.transports, ["http", "websocket", "webrtc"])
    assert.equal(command.capability, writes.has(command.name) ? "workspace.write" : "host.observe")
    assert.equal(command.risk, writes.has(command.name) ? "high" : "low")
    // Rendering only processes authorized tokens and confines destination paths;
    // it is a workspace operation, not a host-administration step-up.
    assert.equal(command.approval, "none")
    assert.equal(command.idempotency, writes.has(command.name) ? "required" : "structural")
  }
})

test("generated sync requests and responses preserve optional bounded opaque cursors", () => {
  const inspected = inspectCommittedContract()
  const command = inspected.desiredHostCommandCatalog.commands.find((entry) => entry.name === "sync_pull")
  assert.ok(command)
  const ajv = new Ajv2020({ validateFormats: false })
  ajv.addKeyword("x-cognia-wire-source")
  const request = ajv.compile(command.inputSchema)
  for (const cursor of [undefined, "", "opaque-position", "x".repeat(4096)]) {
    assert.equal(request({ table: "messages", since: 0, ...(cursor === undefined ? {} : { cursor }) }), true)
  }
  for (const cursor of [null, 42, "x".repeat(4097)]) {
    assert.equal(request({ table: "messages", since: 0, cursor }), false)
  }
  const response = ajv.compile(command.outputSchema)
  const delta = { rows: [], deleted_ids: [], next_since: 12 }
  assert.equal(response(delta), true)
  assert.equal(response({ ...delta, next_cursor: "", has_more: false }), true)
  assert.equal(response({ ...delta, next_cursor: "x".repeat(4096), has_more: true }), true)
  for (const next_cursor of [null, 42, "x".repeat(4097)]) {
    assert.equal(response({ ...delta, next_cursor }), false)
  }
})

test("publishes the concrete raw result contract in OpenAPI and the host catalog", () => {
  const inspected = inspectCommittedContract()
  const command = inspected.desiredHostCommandCatalog.commands.find(
    (entry) => entry.name === "session_list",
  )
  const responseSchema =
    inspected.desiredHeadlessSpec.paths["/internal/_rpc/session_list"].post.responses[200].content[
      "application/json"
    ].schema

  assert.equal(command.outputTyped, true)
  assert.equal(command.outputSchemaSource, "contract")
  assert.deepEqual(responseSchema, command.outputSchema)

  // Both data planes answer the one page envelope (ADR-0175 B3): the direct
  // store adds `total`, the bridge does not, and neither leaks its offset.
  const validate = new Ajv2020().compile(command.outputSchema)
  assert.equal(
    validate({
      items: [
        { id: "direct", title: "Direct", kind: "direct", createdAt: 1, updatedAt: 2 },
      ],
      nextPageToken: "bzoyMA",
      total: 1,
    }),
    true,
  )
  assert.equal(
    validate({
      items: [
        {
          id: "bridge",
          title: "Legacy bridge row",
          projectId: "project-a",
          lastMessagePreview: "Hello",
          lastMessageAt: 2,
          createdAt: 1,
          updatedAt: 2,
        },
      ],
    }),
    true,
  )
  assert.equal(validate({ rows: [], next_offset: 1, has_more: true }), false)
})

test("declares every request schema instead of reading one back out of a match arm", () => {
  const inspected = inspectCommittedContract()

  // ADR-0175 B4. A shape recovered by parsing `required(&args, "x")` calls is
  // whatever the arm happened to compile to, not a contract anybody reviewed,
  // and it silently changes shape when the arm is refactored. The generator
  // refuses one now, so this asserts the refusal is not merely available but
  // currently satisfied.
  const inferred = inspected.errors.filter((error) =>
    error.includes("inferred from the dispatch arm"),
  )
  assert.deepEqual(inferred, [])

  const sources = new Set()
  for (const path of Object.values(inspected.desiredHeadlessSpec.paths)) {
    for (const operation of Object.values(path)) {
      const source = operation?.["x-cognia-request-schema-source"]
      if (source) sources.add(source)
    }
  }
  assert.deepEqual([...sources].sort(), ["contract", "zod-contract"])
})

test("declares required fields locally without weakening conditional request validation", () => {
  const { paths } = inspectCommittedContract().desiredHeadlessSpec
  const input = (name) =>
    paths[`/internal/_rpc/${name}`].post.requestBody.content["application/json"].schema.properties
  for (const name of ["connectors_matrix_crypto_backup", "connectors_matrix_crypto_cross_signing"]) {
    const { req } = input(name)
    const validate = new Ajv2020({ strict: false, validateFormats: false }).compile(req)
    assert.equal(validate({ action: "status", adapterId: "a" }), true)
    for (const branch of req.allOf) {
      const action = branch.if.properties.action.const
      assert.equal(validate({ action, adapterId: "a" }), false, action)
      for (const field of branch.then.required) {
        assert.ok(Object.hasOwn(req.properties, field), field)
        assert.ok(Object.hasOwn(branch.then.properties ?? {}, field), field)
      }
    }
  }
  const { placement } = input("environment_task_shell_exec")
  assert.ok(Object.hasOwn(placement.properties, "spec"))
  const validate = new Ajv2020({ strict: false }).compile(placement)
  assert.equal(validate({ kind: "container" }), false)
  assert.equal(validate({ kind: "container", spec: { image: "demo" } }), true)
})

test("an object the contract leaves open is open on the Host that validates it", () => {
  const read = (file) => JSON.parse(readFileSync(new URL(`../../${file}`, import.meta.url), "utf8"))
  const base = new Map(
    read("crates/cognia-cli/assets/host-command-catalog.json").commands.map((entry) => [entry.name, entry]),
  )
  const device = read("crates/cognia-headless-contract/assets/device-plane-overrides.json").commands
  const stamp = { configId: "config", revision: "r1", lifecycleGeneration: 1 }
  const session = { stamp, chatSessionId: "chat", externalSessionId: "external", requestId: "request" }
  // What a paired page sends. The Host's own parser decides which members an operation takes.
  const requests = {
    external_agent_session_query: {
      ...session,
      action: { operation: "watch", watchId: "request", purpose: "transcript" },
    },
    external_agent_session_mutate: { ...session, action: { operation: "steer", text: "go on" } },
    issue_apply_action: { issueId: "issue", action: { kind: "status", status: "done" } },
    twin_create: { twin: { name: "Ada", description: "notes" } },
    twin_source_create: { source: { twinId: "twin", kind: "text", content: "notes" } },
    external_agent_run_turn: {
      runId: "run",
      chatSessionId: "chat",
      prompt: "go on",
      stamp,
      record: {
        messages: [
          {
            id: "q1",
            role: "user",
            parts: [{ type: "text", text: "go on" }],
            metadata: { createdAt: 1, continuationRuntime: { kind: "host" } },
          },
        ],
        questionId: "q1",
        branch: { kind: "edit", editsMessageId: "q0" },
        activeBranches: { q0: "a0" },
        reply: { messageId: "a2", metadata: { run: { providerId: "external" } } },
      },
    },
    conversation_overrides_update: {
      mutation: { kind: "setStatus", conversationKey: "chat", status: "open" },
    },
    agent_tool_host_control: {
      request: {
        requestId: "request",
        operation: "tool-host-start",
        toolHost: { leaseId: "lease", ownerSessionId: "chat", tools: [] },
      },
    },
  }
  const commands = read("protocol/companion-commands.json").commands
  for (const [name, request] of Object.entries(requests)) {
    const interactive = commands.find((command) => command.name === name).approval === "interactive"
    const planes = [
      [base.get(name).inputSchema, request],
      [
        (device[name] ?? base.get(name)).inputSchema,
        { ...request, ...(interactive ? { adminLease: "lease" } : {}) },
      ],
    ]
    for (const [schema, sent] of planes) {
      const validate = new Ajv2020({ strict: false }).compile(schema)
      assert.ok(validate(sent), `${name}: ${JSON.stringify(validate.errors)}`)
      assert.equal(validate({ ...sent, unknown: true }), false, `${name} stays closed at its root`)
    }
  }
})

test("the phone's ways of adding a twin source pass the Host's own validation", () => {
  const read = (file) => JSON.parse(readFileSync(new URL(`../../${file}`, import.meta.url), "utf8"))
  const entry = read("crates/cognia-cli/assets/host-command-catalog.json").commands.find(
    (command) => command.name === "twin_source_create",
  )
  const device =
    read("crates/cognia-headless-contract/assets/device-plane-overrides.json").commands
      .twin_source_create ?? entry
  const picked = { twinId: "twin", kind: "document", mime: "image/jpeg", base64: "aGk=" }
  const sent = {
    note: { twinId: "twin", kind: "document", format: "markdown", text: "notes" },
    photo: { ...picked, format: "image" },
    file: { ...picked, format: "pdf", mime: "application/pdf", filename: "cv.pdf" },
    "registered source": { source: { twinId: "twin", kind: "document" }, enqueueIngest: true },
  }
  const refused = {
    "nothing to add": { twinId: "twin" },
    "no twin": { text: "notes" },
    "an unknown member": { ...sent.note, path: "/etc/passwd" },
  }
  for (const schema of [entry.inputSchema, device.inputSchema]) {
    const validate = new Ajv2020({ strict: false }).compile(schema)
    for (const [name, request] of Object.entries(sent))
      assert.ok(validate(request), `${name}: ${JSON.stringify(validate.errors)}`)
    for (const [name, request] of Object.entries(refused))
      assert.equal(validate(request), false, name)
  }
})

test("gives the service plane its own request shape only where the planes differ", () => {
  const catalog = JSON.parse(
    readFileSync(new URL("../../protocol/companion-request-schemas.json", import.meta.url), "utf8"),
  )
  const servicePlane = catalog.servicePlaneCommands ?? {}
  const inspected = inspectCommittedContract()

  // The device plane confines a git command to a workspace: `repoPath` and the
  // other absolute host paths are replaced by `workspaceId` plus a path
  // relative to it. The loopback brain runs on the host and names the path
  // directly, so its shape is not the device one with fields added — it is the
  // one the confinement was applied to. Any command whose planes agree must
  // NOT be listed here, or the entry silently becomes the only definition.
  for (const [name, schema] of Object.entries(servicePlane)) {
    const device = catalog.commands[name]
    assert.ok(device, `service-plane shape without a device shape: ${name}`)
    assert.notDeepEqual(
      schema,
      device,
      `${name} lists a service-plane shape identical to its device shape`,
    )
    assert.ok(
      inspected.desiredHeadlessSpec.paths[`/internal/_rpc/${name}`],
      `service-plane shape for a command the service plane does not serve: ${name}`,
    )
  }
  assert.deepEqual(
    Object.keys(servicePlane).filter((name) => !name.startsWith("git_")),
    [],
  )
})

test("merges compatible closed-object allOf request schemas", () => {
  const { desiredHeadlessSpec } = inspectCommittedContract()

  assert.deepEqual(
    desiredHeadlessSpec.paths["/internal/_rpc/agent_task_comment"].post.requestBody.content[
      "application/json"
    ].schema,
    {
      type: "object",
      required: ["agentId", "taskId", "text"],
      properties: {
        agentId: { type: "string", minLength: 1 },
        taskId: { type: "string", minLength: 1 },
        text: { type: "string", minLength: 1, maxLength: 4000 },
        sendTo: {
          type: "string",
          enum: ["agent", "next"],
          description:
            "`agent`: say it to the agent working on the task now. `next`: an instruction for the next attempt. Without it, a note no agent is sent.",
        },
      },
      additionalProperties: false,
    },
  )
})

test("builds a deterministic host catalog from the generated Headless command set", () => {
  const inspected = inspectCommittedContract()
  const first = buildHostCommandCatalog(
    inspected.manifest,
    inspected.remoteNames,
    inspected.desiredHeadlessSpec,
  )
  const second = buildHostCommandCatalog(
    inspected.manifest,
    inspected.remoteNames,
    inspected.desiredHeadlessSpec,
  )
  const rpcNames = Object.keys(inspected.desiredHeadlessSpec.paths)
    .filter((path) => path.startsWith("/internal/_rpc/") && path !== "/internal/_rpc/{name}")
    .map((path) => path.slice("/internal/_rpc/".length))
    .sort()

  assert.deepEqual(
    first.commands.map((command) => command.name),
    rpcNames,
  )
  assert.deepEqual(first, second)
  assert.match(first.catalogHash, /^[a-f0-9]{64}$/)
  assert.match(first.executionHash, /^[a-f0-9]{64}$/)
  assert.equal(first.categories.length, 9)
  assert.equal(first.resources.length > first.categories.length, true)
  assert.equal(new Set(first.resources.map((resource) => resource.id)).size, first.resources.length)
  assert.equal(
    first.resources.find((resource) => resource.id === "plugin-vscode")?.title,
    "Plugin VS Code",
  )
  assert.equal(new Set(first.categories.map((category) => category.id)).size, 9)
  assert.equal(new Set(first.categories.map((category) => category.skill)).size, 9)
  const categoryIds = new Set(first.categories.map((category) => category.id))
  assert.equal(first.commands.every((command) => categoryIds.has(command.category)), true)
  const resourceIds = new Set(first.resources.map((resource) => resource.id))
  assert.equal(first.commands.every((command) => resourceIds.has(command.resource)), true)
  const resourceCategories = new Map(
    first.resources.map((resource) => [resource.id, resource.category]),
  )
  assert.equal(
    first.commands.every(
      (command) => resourceCategories.get(command.resource) === command.category,
    ),
    true,
  )
  assert.equal(first.commands.find((command) => command.name === "session_list")?.outputTyped, true)
  assert.equal(
    first.commands.every(
      (command) =>
        command.outputTyped === true &&
        command.outputSchema !== null &&
        command.outputSchemaSource === "contract",
    ),
    true,
  )
})

test("a reworded command keeps the execution hash and a changed one does not", () => {
  const { manifest, remoteNames, desiredHeadlessSpec, desiredHostCommandCatalog: built } =
    inspectCommittedContract()
  const catalogAfter = (edit) => {
    const spec = structuredClone(desiredHeadlessSpec)
    const contract = structuredClone(manifest)
    edit({
      operation: spec.paths["/internal/_rpc/session_list"].post,
      command: contract.commands.find(({ name }) => name === "session_list"),
    })
    return buildHostCommandCatalog(contract, remoteNames, spec)
  }

  for (const reword of [
    ({ operation }) => (operation.summary = "Other words"),
    ({ operation }) => (operation.description = "Other words."),
    ({ operation }) =>
      (operation.requestBody.content["application/json"].schema.description = "Other words."),
  ]) {
    const { catalogHash, executionHash } = catalogAfter(reword)
    assert.notEqual(catalogHash, built.catalogHash, `${reword}`)
    assert.equal(executionHash, built.executionHash, `${reword}`)
  }

  for (const change of [
    ({ command }) => (command.capability = "sessions.write"),
    ({ command }) => (command.approval = "signed-policy"),
    ({ operation }) =>
      (operation.requestBody.content["application/json"].schema.properties.added = {
        type: "string",
      }),
  ]) {
    assert.notEqual(catalogAfter(change).executionHash, built.executionHash, `${change}`)
  }
})

test("refuses to emit an AsyncAPI that does not cover every bridge frame", () => {
  const inspected = inspectCommittedContract()
  const fixture = JSON.parse(inspected.desiredBridgeFixtureSource)

  // A frame type nobody documented is exactly the shape the worker frames had.
  fixture.frames.somethingNew = { v: 3, type: "worker_reset" }
  assert.throws(
    () =>
      buildHeadlessAsyncApi(inspected.contract, inspected.desiredHostCommandCatalog, fixture),
    /undocumented: worker_reset/,
  )

  // And the reverse: a documented message the fixture never carries is a claim
  // about a wire nobody speaks.
  const withoutWorkers = JSON.parse(inspected.desiredBridgeFixtureSource)
  delete withoutWorkers.frames.workerAttach
  assert.throws(
    () =>
      buildHeadlessAsyncApi(
        inspected.contract,
        inspected.desiredHostCommandCatalog,
        withoutWorkers,
      ),
    /no golden fixture frame: worker_attach/,
  )
})

test("runtime health schemas admit legacy and bootstrap-aware brains", () => {
  const inspected = inspectCommittedContract()
  const asyncApi = parseYaml(inspected.desiredHeadlessAsyncApiSource)
  const fixtures = JSON.parse(inspected.desiredBridgeFixtureSource).frames
  const validatePong = new Ajv2020({ strict: false }).compile(
    asyncApi.components.messages.BridgePongFrame.payload,
  )
  for (const pong of [fixtures.pong, fixtures.pongRuntimeHealth]) {
    assert.equal(validatePong(pong), true, JSON.stringify(validatePong.errors))
  }
  assert.equal(validatePong({ ...fixtures.pong, bootstrapped: "yes" }), false)
  const validateHello = new Ajv2020({ strict: false }).compile(
    asyncApi.components.messages.BridgeHelloFrame.payload,
  )
  for (const hello of [fixtures.hello, fixtures.helloRuntimeHealth]) {
    assert.equal(validateHello(hello), true, JSON.stringify(validateHello.errors))
    assert.equal(hello.executionHash, inspected.desiredHostCommandCatalog.executionHash)
  }
  const responses = JSON.parse(readFileSync(new URL("../../protocol/companion-response-schemas.json", import.meta.url), "utf8"))
  const runtimeSchema = responses.$defs.HostRuntime
  const validateRuntime = new Ajv2020({ strict: false }).compile(runtimeSchema)
  const runtime = { name: "scheduler", state: "failed", restartable: true, restarts: 0 }
  for (const criticality of [undefined, "required", "optional"]) {
    assert.equal(validateRuntime({ ...runtime, ...(criticality ? { criticality } : {}) }), true)
  }
  assert.equal(validateRuntime({ ...runtime, criticality: "unknown" }), false)
  assert.equal(validateRuntime({ ...runtime, unexpected: true }), false)
})

test("generates one drift-free identity for HTTP, WebSocket, CLI, and bridge consumers", () => {
  const inspected = inspectCommittedContract()
  const catalog = inspected.desiredHostCommandCatalog
  const asyncApi = parseYaml(inspected.desiredHeadlessAsyncApiSource)

  assert.equal(asyncApi.asyncapi, "3.0.0")
  assert.equal(asyncApi.info["x-cognia-catalog-hash"], catalog.catalogHash)
  assert.equal(asyncApi.info.version, String(catalog.schemaVersion))
  assert.equal(asyncApi.channels.headlessEvents.address, "/internal/events")
  assert.equal(asyncApi.channels.headlessBridge.address, "/internal/bridge")
  assert.match(
    inspected.desiredHeadlessContractIdentitySource,
    new RegExp(`HEADLESS_CATALOG_HASH = "${catalog.catalogHash}"`),
  )
  assert.match(
    inspected.desiredHeadlessContractIdentitySource,
    new RegExp(`HEADLESS_EXECUTION_HASH = "${catalog.executionHash}"`),
  )
  assert.match(
    inspected.desiredHeadlessContractIdentitySource,
    new RegExp(`HEADLESS_CONTRACT_VERSION = ${catalog.schemaVersion}`),
  )
  const bridgeFixture = JSON.parse(inspected.desiredBridgeFixtureSource)

  // Every frame the two languages already agree on must be documented. The
  // spec listed seven of ten for a long time: `worker_attach`, `worker_frame`
  // and `worker_detach` were live in protocol.ts, in ws_bridge.rs and in this
  // very fixture, and the only assertion here read two entries to check a hash.
  const documentedFrameTypes = new Set(
    Object.values(asyncApi.channels.headlessBridge.messages).map(
      (ref) => asyncApi.components.messages[ref.$ref.split("/").pop()].payload.properties.type.const,
    ),
  )
  const fixtureFrameTypes = new Set(
    Object.values(bridgeFixture.frames).map((frame) => frame.type),
  )
  assert.deepEqual(
    [...fixtureFrameTypes].sort(),
    [...documentedFrameTypes].sort(),
    "the AsyncAPI bridge channel must document exactly the fixture's frame types",
  )
  assert.ok(fixtureFrameTypes.size >= 10, `expected all ten frame types, saw ${fixtureFrameTypes.size}`)

  for (const frame of Object.values(bridgeFixture.frames).filter((frame) =>
    ["hello", "hello_ack", "hello_refused"].includes(frame.type),
  )) {
    assert.equal(frame.executionHash, catalog.executionHash)
    assert.equal("catalogHash" in frame, false)
    assert.equal(frame.contractVersion, catalog.schemaVersion)
  }
  assert.equal(inspected.headlessAsyncApiDrift, false)
  assert.equal(inspected.hostCommandCatalogDrift, false)
  assert.equal(inspected.headlessContractIdentityDrift, false)
  assert.equal(inspected.bridgeFixtureDrift, false)
})

test("publishes promoted request contracts and the durable Headless control routes", () => {
  const inspected = inspectCommittedContract()
  const generated = inspected.desiredHeadlessSpec["x-cognia-generated"]

  assert.equal(generated.genericRequestSchemaCount, 0)
  assert.equal(inspected.requestSchemaCatalogDrift, false)
  assert.ok(inspected.desiredHeadlessSpec.paths["/internal/operations/{operation_id}"].get)
  assert.ok(inspected.desiredHeadlessSpec.paths["/integrations/mcp/oauth/callback"].get)

  const unownedOpaque = inspected.desiredHostCommandCatalog.commands.filter(
    (command) =>
      JSON.stringify(command.outputSchema).includes("x-cognia-opaque-reason") &&
      typeof command.outputSchema?.["x-cognia-schema-owner"] !== "string",
  )
  assert.deepEqual(unownedOpaque, [])
})

test("compiles every generated Headless input as Draft 2020-12 JSON Schema", () => {
  const { desiredHeadlessSpec } = inspectCommittedContract()
  const ajv = new Ajv2020({ strict: false, allErrors: true, validateFormats: false })

  for (const [path, item] of Object.entries(desiredHeadlessSpec.paths)) {
    if (!path.startsWith("/internal/_rpc/") || path === "/internal/_rpc/{name}") continue
    assert.doesNotThrow(
      () => ajv.compile(item.post.requestBody.content["application/json"].schema),
      path,
    )
  }
})

test("publishes a compilable output contract for every Headless command", () => {
  const { desiredHostCommandCatalog } = inspectCommittedContract()
  const ajv = new Ajv2020({ strict: false, allErrors: true, validateFormats: false })

  assert.equal(desiredHostCommandCatalog.commands.length >= 440, true)
  for (const command of desiredHostCommandCatalog.commands) {
    assert.equal(command.outputTyped, true, command.name)
    assert.equal(command.outputSchemaSource, "contract", command.name)
    assert.ok(command.outputSchema, command.name)
    assert.notDeepEqual(command.outputSchema, {}, command.name)
    assert.doesNotThrow(() => ajv.compile(command.outputSchema), command.name)
  }
})

test("marks fallible args.get reads as required request fields", () => {
  const schemas = extractCommandArgumentSchemas(`
pub(super) async fn dispatch() {
  match name {
        "provider_profiles_import" => {
            let payload = args
                .get("payload")
                .cloned()
                .ok_or_else(|| RpcError::malformed("missing payload".to_string()))?;
            Ok(payload)
        }
        unknown => Err(RpcError::unknown_command(unknown)),
  }
}
`)

  assert.deepEqual(schemas.get("provider_profiles_import"), {
    type: "object",
    required: ["payload"],
    properties: { payload: {} },
    additionalProperties: false,
  })
})

test("generates Apifox-ready parameters for the session_list request body", () => {
  const { desiredHeadlessSpec } = inspectCommittedContract()
  const operation = desiredHeadlessSpec.paths["/internal/_rpc/session_list"].post
  const schema = operation.requestBody.content["application/json"].schema

  assert.equal(operation["x-cognia-request-schema-source"], "contract")
  // Paging is pageSize/pageToken (ADR-0175 B3), both optional, and the old
  // names are gone from the contract rather than merely deprecated.
  assert.equal(schema.required, undefined)
  assert.deepEqual(Object.keys(schema.properties).sort(), ["pageSize", "pageToken", "updatedBefore", "workspaceId"])
  const validate = new Ajv2020({ strict: false }).compile(schema)
  assert.ok(validate({ pageSize: 20 }))
  assert.ok(validate({ workspaceId: "workspace", pageToken: "next" }))
  assert.equal(validate({ workspaceId: "" }), false)
  assert.equal(validate({ workspaceId: "workspace", root: "/" }), false)
  assert.equal(schema.properties.pageSize.type, "integer")
  assert.equal(schema.properties.pageSize.minimum, 1)
  assert.equal(schema.properties.pageSize.maximum, 1000)
  assert.equal(schema.properties.pageToken.type, "string")
  assert.equal(schema.properties.pageToken.minLength, 1)
  assert.equal(schema.properties.updatedBefore.type, "integer")
  assert.equal(schema.additionalProperties, false)
})

test("generates nested array item schemas without generic Apifox placeholders", () => {
  const { desiredHeadlessSpec } = inspectCommittedContract()
  const operation = desiredHeadlessSpec.paths["/internal/_rpc/connector_send"].post
  const schema = operation.requestBody.content["application/json"].schema

  assert.equal(desiredHeadlessSpec["x-cognia-generated"].genericRequestSchemaCount, 0)
  assert.deepEqual(schema.required, ["sessionId", "segments"])
  assert.equal(schema.additionalProperties, false)
  assert.equal(schema.properties.segments.type, "array")
  assert.deepEqual(schema.properties.segments.items, {
    type: "object",
    properties: {
      type: { type: "string" },
      text: { type: "string" },
    },
    additionalProperties: false,
  })
})

test("removes released pairing and remote-control components from the public contract", () => {
  const { desiredPublicSpec } = inspectCommittedContract()

  for (const name of ["IssueResponse", "PairRequest", "PairResponse"]) {
    assert.equal(desiredPublicSpec.components.schemas[name], undefined)
  }
  for (const name of ["PayloadTooLarge", "RemoteControlForbidden", "ServiceTokenRequired"]) {
    assert.equal(desiredPublicSpec.components.responses[name], undefined)
  }
  assert.equal(desiredPublicSpec.components.responses.JwtRejected, undefined)
  const serialized = JSON.stringify(desiredPublicSpec)
  assert.doesNotMatch(serialized, /device JWT|pair JWT|\?token=<jwt>|JwtRejected/)
  assert.doesNotMatch(serialized, /\/(?:api|ws)\/v\d+\//)
  assert.ok(
    desiredPublicSpec.paths["/api/auth/device/challenge"].post.responses[429],
    "pre-auth throttling must be documented",
  )
})

test("documents workflow application routes with their application-scoped bearer authority", () => {
  const { desiredPublicSpec } = inspectCommittedContract()

  // The application's own access rule decides whether its page needs a sign-in.
  for (const path of ["/api/portal/bootstrap", "/api/apps/{app_slug}/bootstrap"]) {
    assert.deepEqual(desiredPublicSpec.paths[path].get.security, [{}, { workflowAppBearer: [] }])
  }
  assert.deepEqual(desiredPublicSpec.paths["/api/apps/{app_slug}/embed-token"].get.security, [])
  assert.deepEqual(desiredPublicSpec.paths["/api/apps/{app_slug}/runs"].post.security, [
    { workflowAppBearer: [] },
  ])
  assert.deepEqual(desiredPublicSpec.paths["/v1/workflows/run"].post.security, [
    { workflowAppBearer: [] },
  ])
  assert.deepEqual(desiredPublicSpec.components.securitySchemes.workflowAppBearer, {
    type: "http",
    scheme: "bearer",
    description:
      "Published workflow application session or application API key, depending on the endpoint.",
  })
})

test("browser socket tickets require a session-bound canonical request", () => {
  const { desiredPublicSpec } = inspectCommittedContract()
  const schema = desiredPublicSpec.components.schemas.SocketTicketRequest
  const browser = schema.oneOf.find((variant) => variant.properties.channel.const === "browser")
  const unbound = schema.oneOf.find((variant) => variant.properties.channel.enum)
  const remoteDesktop = schema.oneOf.find(
    (variant) => variant.properties.channel.const === "remote-desktop"
  )

  assert.deepEqual(browser.required, ["channel", "sessionId"])
  assert.equal(browser.properties.channel.const, "browser")
  assert.equal(browser.properties.sessionId.minLength, 1)
  const unboundChannels = ["events", "terminal", "acp", "worker", "browser-companion"]
  assert.deepEqual(unbound.properties.channel.enum, unboundChannels)
  assert.deepEqual(unbound.required, ["channel"])
  assert.deepEqual(remoteDesktop.required, ["channel", "sessionId"])
  assert.equal(remoteDesktop.properties.sessionId.pattern, "^[0-9a-f]{1,64}$")
  const validate = new Ajv2020({ strict: false }).compile(schema)
  for (const body of [
    { channel: "browser", sessionId: "session" },
    { channel: "remote-desktop", sessionId: "a1" },
    ...unboundChannels.map((channel) => ({ channel })),
  ]) {
    assert.equal(validate(body), true, JSON.stringify(validate.errors))
  }
  for (const body of [
    { channel: "browser" },
    { channel: "browser", sessionId: "" },
    { channel: "remote-desktop" },
    { channel: "remote-desktop", sessionId: "../other" },
    { channel: "events", sessionId: "session" },
    { channel: "unknown" },
  ]) {
    assert.equal(validate(body), false)
  }
  assert.equal(desiredPublicSpec.paths["/api/_rpc/browser_stream_ticket_issue"], undefined)
})

test("ACP WebSocket documents only the canonical socket-ticket authority", () => {
  const { desiredPublicSpec } = inspectCommittedContract()
  const operation = desiredPublicSpec.paths["/ws/acp"].get

  assert.deepEqual(operation.security, [])
  assert.equal(operation.parameters[0].name, "ticket")
  assert.equal(operation.parameters[0].required, true)
  assert.match(operation.description, /bearer tokens are never accepted/i)
})

test("keeps every concrete RPC request Apifox-generatable", () => {
  const { desiredHeadlessSpec } = inspectCommittedContract()
  const failures = []

  const inspectSchema = (schema, location) => {
    if (Array.isArray(schema)) {
      schema.forEach((value, index) => inspectSchema(value, `${location}/${index}`))
      return
    }
    if (!schema || typeof schema !== "object") return
    if (schema.type === "array" && (!schema.items || Object.keys(schema.items).length === 0)) {
      failures.push(`${location}: array has no item schema`)
    }
    if (schema.additionalProperties === true) {
      failures.push(`${location}: arbitrary properties can create property1/property2`)
    }
    for (const [key, value] of Object.entries(schema)) {
      inspectSchema(value, `${location}/${key}`)
    }
  }

  for (const [path, item] of Object.entries(desiredHeadlessSpec.paths)) {
    const operation = item.post
    if (!operation || !path.startsWith("/internal/_rpc/")) continue
    if (operation["x-cognia-request-schema-source"] === "generic-fallback") {
      failures.push(`${path}: generic request fallback`)
    }
    const schema = operation.requestBody?.content?.["application/json"]?.schema
    inspectSchema(schema, path)
  }

  assert.deepEqual(failures, [])
})

const manifest = {
  contractVersion: 3,
  commands: [
    {
      name: "public_read",
      target: "execution",
      operation: "read",
      capability: "host.observe",
      risk: "low",
      approval: "none",
      idempotency: "structural",
      transports: ["http", "websocket"],
      inputSchema: "#/components/schemas/RpcArgs",
      outputSchema: "#/components/schemas/RpcResult",
    },
    {
      name: "service_write",
      target: "service",
      operation: "write",
      capability: "service.internal",
      risk: "high",
      approval: "signed-policy",
      idempotency: "required",
      transports: ["internal"],
      inputSchema: "#/components/schemas/RpcArgs",
      outputSchema: "#/components/schemas/RpcResult",
    },
    {
      name: "client_only",
      target: "client",
      operation: "read",
      capability: "client.read",
      risk: "low",
      approval: "none",
      idempotency: "structural",
      transports: ["internal"],
      inputSchema: "#/components/schemas/RpcArgs",
      outputSchema: "#/components/schemas/RpcResult",
    },
  ],
}

test("classifies device HTTP and headless commands without leaking internal targets", () => {
  const result = classifyCommands(manifest, new Set(["public_read", "service_write"]))

  assert.deepEqual(result.publicNames, ["public_read"])
  assert.deepEqual(result.internalNames, ["public_read", "service_write"])
})

test("command coverage rejects missing dispatch, descriptors, and non-durable mutations", () => {
  const invalid = structuredClone(manifest)
  invalid.commands[1].idempotency = "forbidden"
  invalid.commands[1].transports = ["internal", "http"]

  // `has(arm)` is all the coverage check asks of the dispatch sources. A Set
  // answers it for a fixture. The reverse direction (an arm with no
  // descriptor) is no longer reported: with the allowlist rendered from the
  // contract such an arm is unreachable, not a defect.
  const errors = validateCommandCoverage(invalid, new Set(["public_read"]))

  assert(errors.includes("mutation must use durable idempotency: service_write"))
  assert(errors.includes("service command must be internal-only: service_write"))
  assert(errors.includes("remote command has no canonical dispatch arm: service_write"))
  assert(!errors.some((error) => error.includes("dispatch arm has no command descriptor")))
})

test("classifies every client-only command outside the Headless surface", () => {
  const { manifest, headlessDispositions } = inspectCommittedContract()
  const clientNames = manifest.commands
    .filter((command) => command.target === "client")
    .map((command) => command.name)
    .sort()

  assert.deepEqual([...headlessDispositions.keys()].sort(), clientNames)
  assert.equal(
    [...headlessDispositions.values()].every((entry) =>
      [
        "local-only",
        "brain-owned-bridged",
        "covered-by-headless",
        "runtime-internal",
        "separate-design-required",
        "unexposed-gap",
        "in-progress",
      ].includes(entry.disposition),
    ),
    true,
  )
  assert.equal(headlessDispositions.has("mcp_oauth_authenticate"), false)
  assert.equal(headlessDispositions.get("scheduler_create_task").disposition, "covered-by-headless")
})

test("keeps pet geometry and reviewed cogpack file trees on the local client", () => {
  const { manifest, headlessDispositions } = inspectCommittedContract()
  for (const name of ["pet_window_set_size", "plugin_export_tree", "plugin_install_from_files"]) {
    const command = manifest.commands.find((entry) => entry.name === name)
    assert.ok(command, `${name} must remain inventoried`)
    assert.equal(command.target, "client")
    assert.equal(command.capability, "client.local")
    assert.deepEqual(command.transports, ["internal"])
    assert.equal(headlessDispositions.get(name)?.disposition, "local-only")
  }
})

test("preview phase 1b admits only local service commands without capability receipts", () => {
  const inspected = inspectCommittedContract()
  for (const verb of ["context", "create", "list", "open", "revoke"]) {
    const name = `sandbox_preview_${verb}`
    const command = inspected.manifest.commands.find((entry) => entry.name === name)
    assert.ok(command, `${name} must be inventoried`)
    assert.equal(command.target, "service")
    assert.deepEqual(command.transports, ["internal"])
    assert.equal(inspected.headlessDispositions.has(name), false)
    assert.equal(inspected.remoteNames.has(name), true)
    assert.equal(inspected.desiredPublicSpec.paths[`/api/_rpc/${name}`], undefined)
    assert.ok(inspected.desiredHeadlessSpec.paths[`/internal/_rpc/${name}`])
    if (verb === "create" || verb === "open") assert.equal(command.idempotency, "forbidden")
  }
})

test("ephemeral preview receipt exemption cannot admit other mutations or devices", () => {
  const local = {
    name: "sandbox_preview_create", arm: "sandbox_preview_create", target: "service", operation: "write",
    idempotency: "forbidden", transports: ["internal"],
  }
  const arms = new Set(["sandbox_preview_create"])
  assert.deepEqual(validateCommandCoverage({ commands: [local] }, arms), [])
  for (const patch of [
    { name: "secret_create" }, { target: "execution" }, { target: "client" }, { transports: ["http"] },
  ]) {
    const command = { ...local, ...patch }
    const errors = validateCommandCoverage({ commands: [command] }, arms)
    assert.ok(errors.includes(`mutation must use durable idempotency: ${command.name}`))
  }
})

test("preview request contract bounds expiry and refuses inert paired-device audience", () => {
  const schemas = buildCompanionRequestSchemaContracts()
  const validate = new Ajv2020().compile(schemas.get("sandbox_preview_create"))
  const request = {
    projectId: "project", workspaceId: "workspace", provider: "docker", containerId: "container",
    port: { kind: "fixed", port: 3000 },
  }
  assert.equal(validate({ request }), true)
  assert.equal(validate({ request: { ...request, originMode: "localhost" } }), true)
  assert.equal(validate({ request: { ...request, originMode: "loopback" } }), true)
  assert.equal(validate({ request: { ...request, originMode: "public" } }), false)
  assert.equal(validate({ request: { ...request, expiresInSeconds: 3600 } }), true)
  assert.equal(validate({ request: { ...request, expiresInSeconds: 3601 } }), false)
  assert.equal(validate({ request: { ...request, expiresInSeconds: 0 } }), false)
  assert.equal(validate({ request: { ...request, port: { kind: "fixed", port: 0 } } }), false)
  assert.equal(validate({ request: { ...request, port: { kind: "workspace-lease-offset", offset: 0 } } }), true)
  assert.equal(validate({ request: { ...request, audience: { kind: "localOwner" } } }), true)
  assert.equal(validate({ request: { ...request, audience: { kind: "pairedDevice", deviceId: "phone" } } }), false)
})

test("rejects versioned committed RPC paths instead of silently migrating them", () => {
  const publicPaths = {
    "/api/v1/_rpc/{name}": { post: { operationId: "rpcDispatch" } },
    "/api/v1/_rpc/public_read": { post: { operationId: "rpcPublicRead" } },
    "/api/v1/_rpc/service_write": { post: { operationId: "rpcServiceWrite" } },
  }

  assert.throws(
    () =>
      reconcileRpcPaths({
        publicPaths,
        internalPaths: {},
        manifest,
        remoteNames: new Set(["public_read", "service_write"]),
      }),
    /versioned public paths are forbidden/,
  )
})

test("reconciles canonical public RPC paths into the isolated internal spec", () => {
  const result = reconcileRpcPaths({
    publicPaths: {
      "/api/_rpc/{name}": { post: { operationId: "rpcDispatch" } },
      "/api/_rpc/public_read": { post: { operationId: "rpcPublicRead" } },
    },
    internalPaths: {},
    manifest,
    remoteNames: new Set(["public_read", "service_write"]),
  })

  assert.deepEqual(Object.keys(result.publicPaths).sort(), [
    "/api/_rpc/public_read",
    "/api/_rpc/{name}",
  ])
  assert.deepEqual(Object.keys(result.internalPaths).sort(), [
    "/internal/_rpc/public_read",
    "/internal/_rpc/service_write",
    "/internal/_rpc/{name}",
  ])
  assert.equal(
    result.internalPaths["/internal/_rpc/service_write"].post.operationId,
    "internalRpcServiceWrite",
  )
})

test("extracts Axum route methods and paths across multiline registrations", () => {
  const source = `
    Router::new()
      .route("/healthz", get(healthz))
      .route("/api/policies", get(list_policies).post(create_policy))
      .route("/ws/events", any(events_handler))
      .route(
        "/internal/_rpc/{name}",
        post(rpc_handler),
      );
  `

  assert.deepEqual([...extractRuntimeRoutes(source)].sort(), [
    "* /ws/events",
    "GET /api/policies",
    "GET /healthz",
    "POST /api/policies",
    "POST /internal/_rpc/{name}",
  ])
})

test("runtime route collection ignores test routers and rejects duplicate registrations", () => {
  const first = `
    Router::new().route("/healthz", get(healthz));

    #[cfg(test)]
    mod tests {
      fn router() { Router::new().route("/test-only", post(handler)); }
    }
  `
  const second = `Router::new().route("/healthz", get(other_healthz));`
  const result = collectRuntimeRoutes([
    ["first.rs", first],
    ["second.rs", second],
  ])

  assert.deepEqual([...result.routes], ["GET /healthz"])
  assert.deepEqual(result.errors, [
    "duplicate runtime route registration: GET /healthz (second.rs)",
  ])
})

test("a nested router's routes are collected under the prefix the listener mounts them at", () => {
  // Seventeen live routes were invisible to the contract because their routers
  // are merged after `with_state` from files the scan never opened, and their
  // paths are relative to a `nest()` prefix.
  const nested = `
    Router::new()
      .route("/health", get(health))
      .route("/webhook/{adapter_type}/{adapter_id}", any(webhook));
  `

  assert.deepEqual([...extractRuntimeRoutes(nested, "/connectors")].sort(), [
    "* /connectors/webhook/{adapter_type}/{adapter_id}",
    "GET /connectors/health",
  ])

  // A root-mounted router is unchanged.
  assert.deepEqual([...extractRuntimeRoutes(nested)].sort(), [
    "* /webhook/{adapter_type}/{adapter_id}",
    "GET /health",
  ])
})

test("a declared mount that the server never nests is reported, not silently trusted", () => {
  const nested = `Router::new().route("/health", get(health));`
  const server = `Router::new().nest("/connectors", connectors::router());`

  assert.deepEqual(
    collectRuntimeRoutes([["connectors.rs", nested, "/connectors"]], server).errors,
    [],
  )

  // A scan describing a surface nobody serves reads exactly like coverage.
  assert.deepEqual(
    collectRuntimeRoutes([["connectors.rs", nested, "/typo"]], server).errors,
    ["declared route mount is never nested in server.rs: /typo (connectors.rs)"],
  )
})

test("repairs required OpenAPI parameters for templated runtime routes", () => {
  const operation = {
    parameters: [{ in: "query", name: "format", schema: { type: "string" } }],
  }

  ensureOperationPathParameters(operation, "/api/sessions/{session_id}/media/{hash}")

  assert.deepEqual(operation.parameters, [
    { in: "query", name: "format", schema: { type: "string" } },
    {
      in: "path",
      name: "session_id",
      required: true,
      schema: { type: "string" },
    },
    {
      in: "path",
      name: "hash",
      required: true,
      schema: { type: "string" },
    },
  ])
})

test("route contract rejects undocumented or unmounted routes", () => {
  const contract = {
    schemaVersion: 1,
    routes: [
      { path: "/healthz", method: "get", document: "public" },
      {
        path: "/internal/{tail}",
        runtimePath: "/internal/{*tail}",
        method: "get",
        document: "headless",
      },
    ],
  }
  const errors = validateRouteContract({
    contract,
    runtimeRoutes: new Set(["GET /healthz"]),
    publicPaths: { "/healthz": { get: {} } },
    internalPaths: {},
  })

  assert(errors.some((error) => error.includes("not mounted: GET /internal/{*tail}")))
  assert(errors.some((error) => error.includes("missing from headless spec: GET /internal/{tail}")))
})

test("route contract rejects method mismatches, undeclared routes, and versioned routes", () => {
  const errors = validateRouteContract({
    contract: {
      schemaVersion: 1,
      routes: [{ path: "/healthz", method: "get", document: "public" }],
    },
    runtimeRoutes: new Set([
      "POST /healthz",
      "GET /api/private",
      "* /ws/v2/events",
    ]),
    publicPaths: { "/healthz": { get: {} } },
    internalPaths: {},
  })

  assert(errors.includes("not mounted: GET /healthz"))
  assert(errors.includes("not declared: POST /healthz"))
  assert(errors.includes("not declared: GET /api/private"))
  assert(errors.includes("not declared: * /ws/v2/events"))
  assert(errors.includes("versioned runtime path is forbidden: /ws/v2/events"))
})

test("an Axum any route satisfies the declared websocket GET contract", () => {
  const errors = validateRouteContract({
    contract: {
      schemaVersion: 1,
      routes: [{ path: "/ws/events", method: "get", document: "public" }],
    },
    runtimeRoutes: new Set(["* /ws/events"]),
    publicPaths: { "/ws/events": { get: {} } },
    internalPaths: {},
  })

  assert.deepEqual(errors, [])
})

test("documents the canonical RPC completion and running envelopes", () => {
  const { desiredPublicSpec, desiredHeadlessSpec } = inspectCommittedContract()
  const genericResponses = desiredPublicSpec.paths["/api/_rpc/{name}"].post.responses
  const concretePath = Object.keys(desiredPublicSpec.paths).find(
    (path) => path.startsWith("/api/_rpc/") && path !== "/api/_rpc/{name}"
  )
  assert.ok(concretePath)
  const concreteResponses = desiredPublicSpec.paths[concretePath].post.responses

  assert.equal(
    genericResponses[200].content["application/json"].schema.$ref,
    "#/components/schemas/RpcCompletedResponse"
  )
  // A still-running command answers with the Operation document (ADR-0175 B3).
  assert.equal(
    genericResponses[202].content["application/json"].schema.$ref,
    "#/components/schemas/Operation"
  )
  assert.equal(genericResponses[415].$ref, "#/components/responses/PublicApiError")
  assert.equal(genericResponses[410].$ref, "#/components/responses/PublicApiError")
  // Every refusal is one RFC 9457 document (ADR-0175), served as problem+json.
  for (const status of [400, 401, 403, 404, 409, 410, 415, 422, 428, 429, 500, 503]) {
    assert.equal(concreteResponses[status].$ref, `#/components/responses/RpcProblem${status}`)
    const response = desiredPublicSpec.components.responses[`RpcProblem${status}`]
    assert.ok(response, `concrete RPC documents ${status}`)
    assert.equal(
      response.content["application/problem+json"].schema.$ref,
      "#/components/schemas/Problem",
      `${status} is a problem document`
    )
    assert.equal(response.content["application/json"], undefined, `${status} has no legacy body`)
    assert.ok(response.headers["x-request-id"], `${status} mirrors the request id`)
  }
  assert.deepEqual(concreteResponses[200].content["application/json"].schema.required, [
    "requestId",
    "result",
  ])
  assert.equal(
    concreteResponses[202].content["application/json"].schema.$ref,
    "#/components/schemas/Operation"
  )
  assert.equal(
    desiredHeadlessSpec.paths["/internal/_rpc/{name}"].post.responses[202].content[
      "application/json"
    ].schema.$ref,
    "#/components/schemas/Operation"
  )
})

test("documents one Operation document on both planes and keeps the old names as aliases", () => {
  const { desiredPublicSpec, desiredHeadlessSpec } = inspectCommittedContract()
  for (const spec of [desiredPublicSpec, desiredHeadlessSpec]) {
    const operation = spec.components.schemas.Operation
    assert.deepEqual(operation.required, ["id", "done", "status", "metadata"])
    assert.equal(operation.additionalProperties, false)
    assert.equal(operation.properties.error.$ref, "#/components/schemas/Problem")
    assert.deepEqual(operation.properties.metadata.required, ["createdAt", "updatedAt"])
    assert.ok(operation.properties.status.enum.includes("running"))
    assert.ok(operation.properties.status.enum.includes("succeeded"))
  }
  const publicSchemas = desiredPublicSpec.components.schemas
  assert.deepEqual(publicSchemas.RpcRunningResponse, { $ref: "#/components/schemas/Operation" })
  assert.deepEqual(publicSchemas.OperationSummary, { $ref: "#/components/schemas/Operation" })
  const internalSchemas = desiredHeadlessSpec.components.schemas
  assert.deepEqual(internalSchemas.InternalRpcRunningResponse, {
    $ref: "#/components/schemas/Operation",
  })
  assert.deepEqual(internalSchemas.InternalOperationSummary, {
    $ref: "#/components/schemas/Operation",
  })
  assert.equal(
    desiredHeadlessSpec.paths["/internal/operations/{operation_id}"].get.responses[200].content[
      "application/json"
    ].schema.$ref,
    "#/components/schemas/Operation"
  )
})

test("documents canonical identity and owner-management response shapes", () => {
  const { desiredPublicSpec } = inspectCommittedContract()
  const schemas = desiredPublicSpec.components.schemas

  assert.deepEqual(schemas.WhoamiResponse.required, [
    "deviceId",
    "accountId",
    "serverVersion",
    "tlsFingerprint",
    "contractVersion",
    "catalogHash",
    "catalogUrl",
  ])
  assert.equal(schemas.WhoamiResponse.properties.device_id, undefined)
  // The token is the device handshake, so it names the contract too.
  assert.deepEqual(schemas.DeviceTokenResponse.required, [
    "accessToken",
    "tokenType",
    "expiresIn",
    "contractVersion",
    "catalogHash",
  ])
  assert.equal(
    desiredPublicSpec.paths["/api/devices"].get.responses[200].content["application/json"].schema
      .$ref,
    "#/components/schemas/DevicesResponse"
  )
  assert.equal(
    desiredPublicSpec.paths["/api/invitations"].post.requestBody.content["application/json"].schema
      .$ref,
    "#/components/schemas/InvitationRequest"
  )
  assert.equal(
    desiredPublicSpec.paths["/api/operations/{operation_id}"].get.responses[200].content[
      "application/json"
    ].schema.$ref,
    "#/components/schemas/Operation"
  )
})

test("documents discovery, media, browser, and A2A wire interfaces", () => {
  const { desiredPublicSpec } = inspectCommittedContract()
  const paths = desiredPublicSpec.paths

  assert.equal(
    paths["/.well-known/agent-card.json"].get.responses[200].content["application/json"].schema
      .$ref,
    "#/components/schemas/A2aAgentCard",
  )
  assert.equal(paths["/.well-known/agent-card.json"].get.responses[401], undefined)

  const media = paths["/api/sessions/{session_id}/media/{hash}"].get
  assert.equal(media.responses[200].content["application/octet-stream"].schema.format, "binary")
  assert.deepEqual(
    media.parameters.find((parameter) => parameter.name === "variant").schema.enum,
    ["thumbnail", "canonical", "original"],
  )
  for (const status of [400, 401, 404, 413, 503]) assert.ok(media.responses[status])

  const browser = paths["/ws/browser/{session_id}"].get
  assert.ok(browser.responses[101])
  assert.equal(
    browser.responses[200].content["application/json"].schema.$ref,
    "#/components/schemas/BrowserSocketTextFrame",
  )
  assert.ok(browser["x-websocket"].inboundFrames)
  assert.ok(browser["x-websocket"].outboundFrames)

  const desktop = paths["/ws/remote-desktop/{session_id}"].get
  assert.match(desktop.responses[101].description, /binary RFB/)
  assert.match(desktop.responses[200]?.description ?? "", /tooling/)

  const a2a = paths["/a2a"].post
  assert.equal(
    a2a.requestBody.content["application/json"].schema.$ref,
    "#/components/schemas/A2aJsonRpcRequest",
  )
  assert.equal(
    a2a.responses[200].content["application/json"].schema.$ref,
    "#/components/schemas/A2aJsonRpcResponse",
  )
  assert.ok(a2a.responses[401])
  assert.ok(a2a.responses[422])
})

test("one error document, one discovery shape, on both planes (ADR-0175)", () => {
  const { desiredPublicSpec, desiredHeadlessSpec, manifest } = inspectCommittedContract()
  for (const [label, spec] of [
    ["public", desiredPublicSpec],
    ["headless", desiredHeadlessSpec],
  ]) {
    const problem = spec.components.schemas.Problem
    assert.ok(problem, `${label}: Problem component`)
    assert.deepEqual(problem.required, [
      "type",
      "title",
      "status",
      "detail",
      "code",
      "requestId",
      "retryable",
      "details",
    ])
    assert.equal(problem.additionalProperties, false)
    // The old name survives only as an alias, so nothing can document the
    // legacy flat or nested envelope again.
    assert.deepEqual(spec.components.schemas.RpcError, { $ref: "#/components/schemas/Problem" })
    assert.equal(spec.components.schemas.CanonicalApiError, undefined)
    assert.equal(spec.components.schemas.ServiceTokenError, undefined)
    for (const response of Object.values(spec.components.responses)) {
      if (!response.content) continue
      const media = Object.keys(response.content)
      if (media.includes("application/problem+json")) {
        assert.equal(response.content["application/problem+json"].schema.$ref, "#/components/schemas/Problem")
        assert.ok(response.headers?.["x-request-id"])
      }
    }
    assert.equal(
      spec.components.schemas.CommandCatalog.properties.commands.items.$ref,
      "#/components/schemas/CommandDescriptor"
    )
    assert.deepEqual(
      Object.keys(spec.components.schemas.CommandDescriptor.properties).sort(),
      Object.keys(manifest.commands[0]).sort(),
      `${label}: the descriptor schema names exactly the contract's fields`
    )
  }
  for (const [name, content] of [
    ["PublicApiError", desiredPublicSpec.components.responses.PublicApiError.content],
    ["AuthenticationRejected", desiredPublicSpec.components.responses.AuthenticationRejected.content],
    ["HeadlessRpcError", desiredHeadlessSpec.components.responses.HeadlessRpcError.content],
    ["ServiceTokenRejected", desiredHeadlessSpec.components.responses.ServiceTokenRejected.content],
  ]) {
    assert.deepEqual(Object.keys(content), ["application/problem+json"], name)
  }

  const device = desiredPublicSpec.paths["/api/catalog"].get
  const service = desiredHeadlessSpec.paths["/internal/catalog"].get
  for (const [label, operation] of [
    ["device", device],
    ["service", service],
  ]) {
    assert.ok(operation, `${label} catalog route`)
    assert.equal(
      operation.responses[200].content["application/json"].schema.$ref,
      "#/components/schemas/CommandCatalog"
    )
    assert.ok(operation.responses[200].headers.ETag, `${label}: ETag`)
    assert.ok(operation.responses[304], `${label}: 304`)
    assert.ok(operation.parameters.some((parameter) => parameter.name === "If-None-Match"))
  }
  assert.deepEqual(device.security, [{ dpopAccess: [] }])
  assert.equal(device.responses[401].$ref, "#/components/responses/AuthenticationRejected")
  assert.equal(service.responses[401].$ref, "#/components/responses/ServiceTokenRejected")
  assert.equal(
    desiredPublicSpec.components.schemas.WhoamiResponse.properties.catalogUrl.type,
    "string"
  )
})

test("the host catalog and the Rust table carry the manifest's contract version", () => {
  const inspected = inspectCommittedContract()
  assert.equal(inspected.desiredHostCommandCatalog.schemaVersion, inspected.manifest.contractVersion)
  assert.match(
    inspected.desiredKnownCommandsRustSource,
    new RegExp(`^pub const CONTRACT_VERSION: u32 = ${inspected.manifest.contractVersion};$`, "m")
  )
  assert.match(
    inspected.desiredKnownCommandsRustSource,
    new RegExp(`CATALOG_HASH: &str = "${inspected.desiredHostCommandCatalog.catalogHash}"`)
  )
  const rows = inspected.desiredKnownCommandsRustSource.match(/^\s+WireCommand \{ name: "/gm).length
  assert.equal(rows, inspected.manifest.commands.length)
  // The remote set is a fact of the contract: every non-client descriptor.
  assert.equal(
    inspected.remoteNames.size,
    inspected.manifest.commands.filter((command) => command.target !== "client").length
  )
})


test("gateway task deletion is granted as agent control and validates task identity on both API planes", () => {
  const inspected = inspectCommittedContract()
  const name = "external_agent_delete_gateway_task"
  const command = inspected.manifest.commands.find((entry) => entry.name === name)
  assert.equal(command.capability, "process.spawn")
  assert.equal(command.idempotency, "required")
  assert.equal(command.target, "execution")
  assert.ok(inspected.remoteNames.has(name))
  for (const [spec, prefix] of [[inspected.desiredPublicSpec, "/api/_rpc/"], [inspected.desiredHeadlessSpec, "/internal/_rpc/"]]) {
    const operation = spec.paths[`${prefix}${name}`].post
    assert.ok(operation)
    const validate = new Ajv2020({ strict: false }).compile(operation.requestBody.content["application/json"].schema)
    assert.equal(validate({ task_id: "task-a_1" }), true, JSON.stringify(validate.errors))
    assert.equal(validate({ taskId: "task-a_1" }), true, JSON.stringify(validate.errors))
    for (const body of [{}, { task_id: "../other" }, { task_id: "" }, { task_id: "task", path: "/tmp" }]) {
      assert.equal(validate(body), false)
    }
  }
  const responses = JSON.parse(readFileSync(new URL("../../protocol/companion-response-schemas.json", import.meta.url), "utf8"))
  assert.equal(responses.commands[name].$ref, "#/$defs/NullResult")
})

test("Bot configuration admits explicit bounded authority grants on both API planes", () => {
  const inspected = inspectCommittedContract()
  for (const [spec, prefix] of [[inspected.desiredPublicSpec, "/api/_rpc/"], [inspected.desiredHeadlessSpec, "/internal/_rpc/"]]) {
    const operation = spec.paths[`${prefix}bot_installation_mutate`].post
    const validate = new Ajv2020({ strict: false }).compile(operation.requestBody.content["application/json"].schema)
    const input = {
      operation: "config", operationId: "123e4567-e89b-42d3-a456-426614174000", installationId: "bot-1", config: {},
      // A device sends its approval along. The Host takes it off again.
      ...(prefix.startsWith("/api/") ? { adminLease: "lease" } : {}),
    }
    const grant = { maxAuthority: "bypassPermissions", maxAutonomy: "autopilot", requireApprovalForWrites: false }
    assert.equal(validate(input), true)
    assert.equal(validate({ ...input, policyGrant: grant }), true, JSON.stringify(validate.errors))
    assert.equal(validate({ ...input, policyGrant: { ...grant, maxConcurrentRuns: 99 } }), false)
    assert.equal(validate({ ...input, policyGrant: { ...grant, maxAuthority: "anything" } }), false)
  }
})


test("Git clone output contracts admit service paths and sanitized device references", () => {
  const catalog = JSON.parse(readFileSync(new URL("../../protocol/companion-response-schemas.json", import.meta.url), "utf8"))
  for (const name of ["git_clone", "git_clone_guarded"]) {
    const validate = new Ajv2020({ strict: false }).compile({ ...catalog.commands[name], $defs: catalog.$defs })
    for (const value of ["/host/workspaces/owned-run", { kind: "authorized-root", rootId: "owned-root", relativePath: "checkout" }, { kind: "plugin-cache", pluginId: "github-devin-bot", segments: ["bot-runs", "run"] }]) {
      assert.equal(validate(value), true, JSON.stringify(validate.errors))
    }
    for (const value of [null, "", {}, { kind: "plugin-cache", pluginId: "github-devin-bot" }, { kind: "authorized-root", rootId: "", relativePath: "checkout" }]) {
      assert.equal(validate(value), false)
    }
  }
})


test("Git fetch admits exact SHA acquisition on the service and device contracts", () => {
  const catalog = JSON.parse(readFileSync(new URL("../../protocol/companion-request-schemas.json", import.meta.url), "utf8"))
  for (const [schema, base] of [[catalog.servicePlaneCommands.git_fetch, { repoPath: "/host/workspaces/run" }], [catalog.commands.git_fetch, { workspaceId: "workspace", adminLease: "approved-lease" }]]) {
    const validate = new Ajv2020({ strict: false }).compile(schema)
    assert.equal(validate({ ...base, remote: null }), true, JSON.stringify(validate.errors))
    for (const refspec of [undefined, "a".repeat(40), "b".repeat(64)]) {
      assert.equal(validate({ ...base, remote: "origin", ...(refspec ? { refspec } : {}) }), true, JSON.stringify(validate.errors))
    }
    for (const refspec of ["HEAD:refs/heads/main", "--upload-pack=evil", "", null]) {
      assert.equal(validate({ ...base, refspec }), false)
    }
  }
})


test("Git fetch admits credentialed branch and PR-head targets only on the service contract", () => {
  const catalog = JSON.parse(readFileSync(new URL("../../protocol/companion-request-schemas.json", import.meta.url), "utf8"))
  const service = new Ajv2020({ strict: false }).compile(catalog.servicePlaneCommands.git_fetch)
  const device = new Ajv2020({ strict: false }).compile(catalog.commands.git_fetch)
  const serviceBase = { repoPath: "/host/workspaces/run", remote: "origin", token: "test-token" }
  const deviceBase = { workspaceId: "workspace", adminLease: "approved-lease", remote: "origin" }

  // Credentialed service fetches use FetchTarget; the device contract stays
  // SHA-only and never admits the service's one-shot credential.
  for (const refspec of ["main", "feature/fix", "refs/heads/feature/fix", "refs/pull/7/head"]) {
    assert.equal(service({ ...serviceBase, refspec }), true, JSON.stringify(service.errors))
    assert.equal(device({ ...deviceBase, refspec }), false, refspec)
    assert.equal(device({ ...deviceBase, refspec, token: "test-token" }), false, refspec)
  }
  for (const refspec of ["a".repeat(40), "b".repeat(64)]) {
    assert.equal(service({ ...serviceBase, refspec }), true, JSON.stringify(service.errors))
    assert.equal(device({ ...deviceBase, refspec, token: "test-token" }), false)
  }
  for (const refspec of ["HEAD:refs/heads/main", "--upload-pack=evil", "", null]) {
    assert.equal(service({ ...serviceBase, refspec }), false, String(refspec))
  }
})

test("managed desktop handoff admits immutable selectors and qualified readiness", () => {
  const requests = JSON.parse(readFileSync(new URL("../../protocol/companion-request-schemas.json", import.meta.url), "utf8"))
  const responses = JSON.parse(readFileSync(new URL("../../protocol/companion-response-schemas.json", import.meta.url), "utf8"))
  const commands = JSON.parse(readFileSync(new URL("../../protocol/companion-commands.json", import.meta.url), "utf8")).commands
  const ajv = new Ajv2020({ strict: false })
  const validate = ajv.compile(requests.commands.managed_desktop_handoff_prepare)
  const criterion = { description: "Page loads", screenshotRequired: true }
  const body = { deliveryId: "delivery", deliveryRevision: 1, mode: "commit", providerConfigId: "e2b", lifetimeSeconds: 60, criteria: [criterion], acceptanceFiles: [], argv: [] }
  assert.equal(validate(body), true, JSON.stringify(validate.errors))
  assert.equal(validate({ ...body, mode: "bundle" }), true, JSON.stringify(validate.errors))
  assert.equal(validate({ ...body, criteria: [{ ...criterion, screenshotRequired: false }] }), true, JSON.stringify(validate.errors))
  for (const invalidCriterion of [
    "Page loads",
    { description: criterion.description },
    { ...criterion, screenshotRequired: "true" },
    { ...criterion, description: "" },
    { ...criterion, description: "x".repeat(1025) },
    { ...criterion, principalId: "forged" },
  ]) {
    assert.equal(validate({ ...body, criteria: [invalidCriterion] }), false, JSON.stringify(invalidCriterion))
  }
  for (const extra of [{ ownerAccountId: "foreign" }, { sourceId: "forged" }, { mode: "livePreview" }, { lifetimeSeconds: 3601 }, { criteria: [] }, { argv: ["npm", "run", "test", "extra"] }]) {
    assert.equal(validate({ ...body, ...extra }), false)
  }
  const validateProposal = ajv.compile({ ...responses.commands.managed_desktop_handoff_prepare, $defs: responses.$defs })
  const proposal = {
    id: "proposal", deliveryId: "delivery", deliveryRevision: 1, mode: "commit",
    commit: "a".repeat(40), expiresAt: 100,
    quote: {
      id: "quote", providerConfigId: "e2b", configRevision: 1, lifetimeSeconds: 60,
      expiresAt: 100, currency: "USD", hourlyRateMicros: 1, maximumComputeCostMicros: 1,
      priceObservedAt: 1, region: null, cpuCount: 2, memoryMb: 4096,
      bindingDigest: "digest", ownerPrincipalId: "owner",
    },
    executionEnabled: false,
    dormantReason: "managed_desktop_handoff_requires_results_qualification",
  }
  assert.equal(validateProposal(proposal), true, JSON.stringify(validateProposal.errors))
  assert.equal(validateProposal({ ...proposal, executionEnabled: true, dormantReason: null }), true, JSON.stringify(validateProposal.errors))
  for (const extra of [{ executionEnabled: "true" }, { dormantReason: "unknown" }, { confirmed: true }]) {
    assert.equal(validateProposal({ ...proposal, ...extra }), false)
  }
  for (const field of ["executionEnabled", "dormantReason"]) {
    const missing = { ...proposal }
    delete missing[field]
    assert.equal(validateProposal(missing), false, field)
  }
  assert.equal(commands.some((command) => /managed_desktop_handoff_(execute|create|smoke)$/.test(command.name)), false)
  assert.equal(commands.find((c) => c.name === "managed_desktop_handoff_revoke_source").idempotency, "required")
  assert.deepEqual(responses.$defs.TaskDeliveryRecord.properties.sourceId.type, ["string", "null"])
  assert.equal(responses.$defs.TaskDeliveryRecord.required.includes("sourceId"), false, "legacy records remain readable but ineligible")
})
test("WeChat runtime schemas preserve admitted replay and atomic credential revisions", () => {
  const responses = JSON.parse(readFileSync(new URL("../../protocol/companion-response-schemas.json", import.meta.url), "utf8"))
  const validateList = new Ajv2020({ strict: false }).compile(responses.commands.connectors_wechat_oa_inbound_list)
  assert.equal(validateList([{ id: "one", xml: "<xml/>", receivedAt: 1, admitted: true }]), true)
  assert.equal(validateList([{ id: "legacy", xml: "<xml/>", receivedAt: 1 }]), true)
  assert.equal(validateList([{ id: "bad", xml: "<xml/>", receivedAt: 1, admitted: "true" }]), false)
  const validateSnapshot = new Ajv2020({ strict: false }).compile(responses.commands.connectors_keyring_get_snapshot)
  assert.equal(validateSnapshot({ value: "fixture", revision: "generation" }), true)
  assert.equal(validateSnapshot(null), true)
  assert.equal(validateSnapshot({ value: "fixture" }), false)
  const validateWebhookList = new Ajv2020({ strict: false }).compile(responses.commands.connectors_webhook_inbound_list)
  assert.equal(validateWebhookList([{ id: "one", payload: "{\"op\":0}", receivedAt: 1, admitted: true }]), true)
  assert.equal(validateWebhookList([{ id: "legacy", payload: "{\"op\":0}", receivedAt: 1 }]), true)
  assert.equal(validateWebhookList([{ id: "bad", payload: "{\"op\":0}", receivedAt: 1, admitted: "true" }]), false)
})


test("scheduled task notification accepts dueReminder without opening unknown fields", () => {
  const responses = JSON.parse(readFileSync(new URL("../../protocol/companion-response-schemas.json", import.meta.url), "utf8"))
  const ajv = new Ajv2020({ strict: false })
  const output = ajv.compile({ ...responses.$defs.TaskNotificationConfig, $defs: responses.$defs })
  const input = ajv.compile(buildCompanionRequestSchemaContracts().get("scheduled_task_create").properties.input.properties.notification)
  const base = { onStart: false, onComplete: false, onError: true }
  for (const dueReminder of [true, false]) {
    assert.equal(output({ ...base, dueReminder }), true, JSON.stringify(output.errors))
    assert.equal(input({ ...base, dueReminder }), true, JSON.stringify(input.errors))
  }
  assert.equal(output(base), true)
  assert.equal(output({ ...base, dueReminder: "false" }), false)
  assert.equal(input({ ...base, dueReminder: "false" }), false)
  assert.equal(output({ ...base, unknown: true }), false)
  assert.equal(input({ ...base, unknown: true }), false)
})


test("paired scheduler requests and responses agree on bounded operations and history", () => {
  const responses = JSON.parse(
    readFileSync(new URL("../../protocol/companion-response-schemas.json", import.meta.url), "utf8")
  )
  const schemas = buildCompanionRequestSchemaContracts()
  const ajv = new Ajv2020({ strict: false })
  const when = "2026-10-21T00:00:00.000Z"
  const taskId = "example"
  const runId = "manual-request"
  const channel = {
    channel: "im",
    eventType: "complete",
    status: "queued",
    attemptedAt: 1,
    attempts: 1,
    outboundJobId: "job",
  }
  const delivery = { eventType: "complete", status: "queued", updatedAt: 1, channels: [channel] }
  const run = {
    id: runId,
    runRevision: "manual-admission",
    taskId,
    taskName: "example",
    taskType: "chat",
    status: "running",
    startedAt: when,
    retryAttempt: 0,
    logs: [],
    delivery,
  }
  const range = { taskId, start: when, end: when, reprocess: "missing", concurrency: 1 }
  for (const [name, request, response] of [
    ["get_run", { runId }, run],
    ["run_now", { taskId, requestId: "request", taskType: "chat" }, run],
    [
      "run_snapshot",
      { limit: 200, revision: "older", offset: 200, since: when },
      {
        revision: "latest",
        baseRevision: "older",
        rows: [run],
        removedIds: ["x"],
        nextOffset: 400,
      },
    ],
    [
      "runs",
      { taskId, limit: 200, beforeStartedAt: when, beforeId: runId, taskType: "chat" },
      [run],
    ],
    ["preview_backfill", range, [{ scheduledFor: when, status: "missing" }]],
    ["backfill_batch", range, [{ ...run, backfillBatchId: "batch" }]],
    ["skip_next", { taskId }, null],
    ["reschedule_next", { taskId, runAt: when }, null],
    [
      "resend_notification",
      { taskId, runId, failedOnly: true },
      { ok: true, delivery, attemptDelivery: delivery },
    ],
    ["cancel_bound_run", { taskId, runId }, { cancelled: false, reason: "task-mismatch" }],
    [
      "commit_import",
      {
        data: { version: 1, tasks: [] },
        mode: "replace",
        expectedTaskVersions: [{ id: taskId, updatedAt: when }],
      },
      { imported: 0, skipped: 0, errors: [] },
    ],
  ]) {
    const key = "scheduled_task_" + name
    assert(schemas.has(key), key)
    const input = ajv.compile(schemas.get(key))
    assert.equal(input(request), true, key + JSON.stringify(input.errors))
    assert(responses.commands[key], key)
    const output = ajv.compile({ ...responses.commands[key], $defs: responses.$defs })
    assert.equal(output(response), true, key + JSON.stringify(output.errors))
  }
  const cancel = ajv.compile(schemas.get("scheduled_task_cancel_bound_run"))
  assert.equal(cancel({ runId }), false)
  const page = ajv.compile(schemas.get("scheduled_task_run_snapshot"))
  assert.equal(page({ limit: 10001 }), false)
  assert.equal(page({ limit: 200, offset: 0 }), false)
})

test("scheduled task run results accept typed execution phases", () => {
  const responses = JSON.parse(readFileSync(new URL("../../protocol/companion-response-schemas.json", import.meta.url), "utf8"))
  const validate = new Ajv2020({ strict: false }).compile({ ...responses.commands.scheduled_task_run_now, $defs: responses.$defs })
  const base = { id: "run", taskId: "task", taskName: "smoke", taskType: "chat", status: "completed", retryAttempt: 0, startedAt: "2026-11-04T00:00:00Z", logs: [] }
  const phase = { name: "fire-delay", startOffsetMs: -15, durationMs: 15 }
  assert.equal(validate({ ...base, phases: [phase, { name: "environment-setup", startOffsetMs: 0, durationMs: 1.5, outcome: "reused" }] }), true, JSON.stringify(validate.errors))
  assert.equal(validate(base), true, JSON.stringify(validate.errors))
  assert.equal(validate({ ...base, runRevision: "approval-1" }), true, JSON.stringify(validate.errors))
  for (const runRevision of ["", null, 1]) {
    assert.equal(validate({ ...base, runRevision }), false)
  }
  for (const invalid of [{ ...phase, name: "unknown" }, { ...phase, durationMs: -1 }, { ...phase, durationMs: "15" }, { ...phase, outcome: "skipped" }, { ...phase, extra: true }]) {
    assert.equal(validate({ ...base, phases: [invalid] }), false, JSON.stringify(invalid))
  }
  assert.equal(validate({ ...base, unknown: true }), false)
})


test("scheduled task pause and resume use the typed task reference", () => {
  const schemas = buildCompanionRequestSchemaContracts()
  const ajv = new Ajv2020({ strict: false })
  for (const name of ["scheduled_task_pause", "scheduled_task_resume"]) {
    assert(schemas.has(name), name)
    const request = ajv.compile(schemas.get(name))
    assert.equal(request({ taskId: "t" }), true)
    assert.equal(request({ taskId: "t", taskType: "chat" }), true)
    assert.equal(request({ taskId: "" }), false)
    assert.equal(request({ taskId: "t", taskType: "invalid" }), false)
    assert.equal(request({ taskId: "t", input: {} }), false)
  }
})

test("scheduled task requests preserve explicit workspace attribution", () => {
  const schemas = buildCompanionRequestSchemaContracts()
  const ajv = new Ajv2020({ strict: false })
  const create = ajv.compile(schemas.get("scheduled_task_create"))
  const update = ajv.compile(schemas.get("scheduled_task_update"))
  const base = { name: "smoke", type: "chat", trigger: { type: "event", eventType: "smoke" } }
  assert.equal(create({ input: { ...base, projectId: "project-default", workspaceResolved: true } }), true, JSON.stringify(create.errors))
  assert.equal(create({ input: { ...base, workspaceResolved: true } }), true)
  assert.equal(update({ taskId: "task", input: { projectId: "project-default" } }), true)
  assert.equal(update({ taskId: "task", input: { projectId: null } }), true)
  for (const extra of [{ projectId: "" }, { projectId: null }, { workspaceResolved: "true" }, { unknown: true }]) {
    assert.equal(create({ input: { ...base, ...extra } }), false, JSON.stringify(extra))
  }
  assert.equal(update({ taskId: "task", input: { projectId: "" } }), false)
})


test("scheduled task wire results preserve workspace and ownership metadata", () => {
  const responses = JSON.parse(readFileSync(new URL("../../protocol/companion-response-schemas.json", import.meta.url), "utf8"))
  const validate = new Ajv2020({ strict: false }).compile({ ...responses.commands.scheduled_task_create, $defs: responses.$defs })
  const base = { id: "task", name: "smoke", type: "chat", trigger: { type: "event", eventType: "smoke" }, config: { timeout: 1000, maxRetries: 0, retryDelay: 0, runMissedOnStartup: false }, notification: { onStart: false, onComplete: false, onError: false }, status: "active", runCount: 0, successCount: 0, failureCount: 0, createdAt: "2026-11-04T00:00:00Z", updatedAt: "2026-11-04T00:00:00Z" }
  const owners = [{ kind: "this-device", reason: "manual", pinnedAt: 10 }, { kind: "remote-host", hostId: "host", hostLabel: "Dev", remoteItemId: "remote-task", operationId: "operation", movedAt: 10 }]
  for (const owner of owners) {
    assert.equal(validate({ ...base, projectId: "project-default", humanRevision: 2, owner, provenance: { kind: "migration", at: 10, sourceLabel: "Dev", operationId: "operation" } }), true, JSON.stringify(validate.errors))
  }
  assert.equal(validate(base), true)
  for (const extra of [{ projectId: 1 }, { humanRevision: -1 }, { humanRevision: 1.5 }, { owner: { kind: "this-device", reason: "invalid", pinnedAt: 10 } }, { provenance: { kind: "import", at: "10" } }, { workspaceResolved: true }, { unknown: true }]) {
    assert.equal(validate({ ...base, ...extra }), false, JSON.stringify(extra))
  }
  const schemas = buildCompanionRequestSchemaContracts()
  const list = new Ajv2020({ strict: false }).compile(schemas.get("scheduled_task_list"))
  const create = new Ajv2020({ strict: false }).compile(schemas.get("scheduled_task_create"))
  assert.equal(list({ filter: { projectId: "project-default" } }), true)
  assert.equal(list({ filter: { projectId: "" } }), false)
  assert.equal(create({ input: { name: "smoke", id: "task", type: "chat", trigger: base.trigger } }), true)
})

test("integration check hold and its stop confirmation are part of the closed request contracts", () => {
  // Postfix review P04: a remote Host refused both, so the hold only worked locally.
  const schemas = buildCompanionRequestSchemaContracts()
  const ajv = new Ajv2020({ strict: false })
  const record = ajv.compile(schemas.get("task_workspace_integration_record_check"))
  const check = { headSha: "h", profileId: "unit", outcome: "passed", tier: null, reportDigest: null, logTail: null, ranAt: 1 }
  const base = { integrationId: "int", candidateSha: "c", check }
  assert.equal(record(base), true, JSON.stringify(record.errors))
  assert.equal(record({ ...base, executorStopUnprovenUntil: 1_800_000_000_000 }), true, JSON.stringify(record.errors))
  assert.equal(record({ ...base, executorStopUnprovenUntil: -1 }), false)
  assert.equal(record({ ...base, executorStopUnprovenUntil: "soon" }), false)
  assert.equal(record({ ...base, unknown: true }), false)
  const abort = ajv.compile(schemas.get("task_workspace_integration_abort"))
  assert.equal(abort({ integrationId: "int" }), true, JSON.stringify(abort.errors))
  assert.equal(abort({ integrationId: "int", executorStopped: true }), true, JSON.stringify(abort.errors))
  assert.equal(abort({ integrationId: "int", executorStopped: "yes" }), false)
  assert.equal(abort({ integrationId: "int", unknown: true }), false)
})
