import { test } from "node:test"
import assert from "node:assert/strict"

import { collectCogniaToolDefs } from "./registry.ts"
import { findTool, firstJson, firstText } from "../../../test-support/tool-result.ts"
import type { ReadTracker } from "../state/read-tracker.ts"
import type { SessionBgShellRegistry } from "../state/host-background-shells.ts"

test("collectCogniaToolDefs returns [] for missing / empty enabled", () => {
  assert.deepEqual(collectCogniaToolDefs(), [])
  assert.deepEqual(collectCogniaToolDefs({ enabled: undefined }), [])
  assert.deepEqual(collectCogniaToolDefs({ enabled: {} }), [])
})

test("collectCogniaToolDefs carries the run's timeout ceiling to Bash", () => {
  const defs = collectCogniaToolDefs({
    enabled: { coreFiles: true },
    readTracker: fakeTracker,
    dispatchPath: "ai-sdk",
    bashPolicy: { maxTimeoutMs: 41_000 },
  })
  assert.match(defs.find((definition) => definition.name === "bash")!.description!, /41000 ms/)
})

test("disposed session tools cannot start a late terminal process", async () => {
  const { createToolSessionContext } = await import("../session.ts")
  const context = createToolSessionContext({ sessionId: "disposed", sendOptions: {} })
  const defs = collectCogniaToolDefs({ enabled: { terminalRepl: true }, ...context.toolContext() })
  await context.disposeProcesses()
  const result = await findTool(defs, "terminal_repl_spawn").handler({
    shell: "/bin/sh",
    cwd: process.cwd(),
    cols: 80,
    rows: 24,
  })
  assert.equal(result.isError, true)
  assert.match(firstText(result), /session is closing/)
})

test("collectCogniaToolDefs returns well-shaped defs for an enabled category", () => {
  const defs = collectCogniaToolDefs({ enabled: { git: true } })
  assert.ok(defs.length > 0)
  for (const d of defs) {
    assert.equal(typeof d.name, "string")
    assert.equal(typeof d.handler, "function")
  }
})

const fakeTracker: ReadTracker = {
  record() {},
  hasRead: () => false,
  assertReadBefore() {},
  clear() {},
}

test("coding discovery keeps read/write primitives resident while management tools remain discoverable", () => {
  const defs = collectCogniaToolDefs({
    enabled: { coreFiles: true },
    readTracker: fakeTracker,
    cwd: ".",
    dispatchPath: "ai-sdk",
    planTools: true,
  })
  for (const name of [
    "read",
    "bash",
    "glob",
    "grep",
    "ls",
    "write",
    "edit",
    "multi_edit",
    "apply_patch",
  ]) {
    assert.equal(
      defs.find((def) => def.name === name)?.alwaysLoad,
      true,
      `${name} must stay resident`
    )
  }
  for (const name of [
    "TodoWrite",
    "TaskCreate",
    "TaskGet",
    "TaskList",
    "TaskUpdate",
    "create_plan",
    "update_plan",
  ]) {
    const def = defs.find((candidate) => candidate.name === name)
    assert.ok(def, `${name} must stay available`)
    assert.notEqual(def.alwaysLoad, true, `${name} should load on demand`)
  }
})

test("coreFiles suite is included on the ai-sdk path when enabled + tracked", () => {
  const defs = collectCogniaToolDefs({
    enabled: { coreFiles: true },
    readTracker: fakeTracker,
    cwd: ".",
    dispatchPath: "ai-sdk",
  })
  const names = defs.map((d) => d.name)
  // Core suite (fixed order) + the cross-provider exit_plan_mode signal that
  // the ai-sdk path always appends.
  assert.deepEqual(names, [
    "grep",
    "glob",
    "read",
    "ls",
    "edit",
    "multi_edit",
    "write",
    "bash",
    "TodoWrite",
    "bash_output",
    "kill_shell",
    "NotebookEdit",
    "apply_patch",
    "TaskCreate",
    "TaskGet",
    "TaskList",
    "TaskUpdate",
    "list_shells",
    "Monitor",
    "monitor_cancel",
    "monitor_list",
    "exit_plan_mode",
  ])
})

test("Anthropic keeps native file tools but still receives the host-backed monitor tools", () => {
  const defaultDefs = collectCogniaToolDefs({
    enabled: { coreFiles: true },
    readTracker: fakeTracker,
    cwd: ".",
    dispatchPath: "anthropic",
  })
  assert.deepEqual(
    defaultDefs.map((definition) => definition.name),
    ["Monitor", "monitor_cancel", "monitor_list"]
  )

  const hatchDefs = collectCogniaToolDefs({
    enabled: { coreFiles: true, coreFilesOnAnthropic: true },
    readTracker: fakeTracker,
    cwd: ".",
    dispatchPath: "anthropic",
  })
  assert.ok(hatchDefs.some((d) => d.name === "grep"))
})

test("coreFiles suite requires a readTracker", () => {
  const defs = collectCogniaToolDefs({
    enabled: { coreFiles: true },
    cwd: ".",
    dispatchPath: "ai-sdk",
  })
  // Without a readTracker the file suite is withheld. Host-backed monitor
  // tools do not read files and remain available alongside exit_plan_mode.
  assert.deepEqual(
    defs.map((d) => d.name),
    ["Monitor", "monitor_cancel", "monitor_list", "exit_plan_mode"]
  )
})

// ADR-0045 §3.2 — the plan-authoring pair. Registered on BOTH dispatch paths
// (no provider ships them natively), but only when the caller opts in, so a
// bare "no categories" call still yields nothing.
test("plan tools are opt-in and available on both dispatch paths", () => {
  assert.deepEqual(collectCogniaToolDefs({ enabled: {} }), [])
  assert.deepEqual(
    collectCogniaToolDefs({ enabled: {}, planTools: true }).map((d) => d.name),
    ["create_plan", "update_plan"]
  )
  for (const dispatchPath of ["anthropic", "ai-sdk"] as const) {
    const names = collectCogniaToolDefs({ enabled: {}, planTools: true, dispatchPath }).map(
      (d) => d.name
    )
    assert.ok(names.includes("create_plan"), dispatchPath)
    assert.ok(names.includes("update_plan"), dispatchPath)
  }
})

test("plan tools acknowledge without side effects (the renderer owns the write)", async () => {
  const defs = collectCogniaToolDefs({ enabled: {}, planTools: true })
  const create = findTool(defs, "create_plan")
  const update = findTool(defs, "update_plan")
  const body = (r: { content: unknown[] }) => firstJson<Record<string, unknown>>(r)
  const created = body(
    await create.handler({ title: "Ship", steps: [{ title: "a" }, { title: "b" }] })
  )
  assert.deepEqual(created, { received: true, persisted: false })
  const updated = body(await update.handler({ stepUpdates: [{ step: 0, status: "completed" }] }))
  assert.deepEqual(updated, { received: true, persisted: false })
})

test("collected native process tools all fail closed when the launcher is missing", async () => {
  const definitions = collectCogniaToolDefs({
    enabled: { coreFiles: true, process: true, shellAdvanced: true },
    dispatchPath: "ai-sdk",
    // Any tracker: the calls must be refused before a file is touched.
    readTracker: fakeTracker,
    cwd: process.cwd(),
    builtinProcessSandbox: {
      launcher: "",
      writableRoots: [process.cwd()],
      readableRoots: [],
      network: false,
    },
  })
  const calls: [string, Record<string, unknown>][] = [
    ["bash", { command: "echo hello" }],
    [
      "start_process",
      { program: "git", args: ["status"], detached: false, cwd: process.cwd(), timeoutSecs: 30 },
    ],
    [
      "shell_execute_advanced",
      { command: "git", args: ["status"], cwd: process.cwd(), timeoutMs: 1000 },
    ],
  ]
  for (const [name, input] of calls) {
    const result = await findTool(definitions, name).handler(input)
    assert.equal(result.isError, true, name)
    assert.match(firstText(result), /launcher is unavailable/, name)
  }
})

test("native process jobs expose their existing output and stop controls without core files", () => {
  const tools = collectCogniaToolDefs({
    enabled: { process: true },
    dispatchPath: "anthropic",
    // Presence is all this path checks; no shell is spawned.
    bgShells: {} as SessionBgShellRegistry,
  })
  const names = tools.map((tool) => tool.name)
  for (const name of ["start_process", "bash_output", "kill_shell", "list_shells"])
    assert.ok(names.includes(name), name)
  assert.equal(new Set(names).size, names.length)
})

test("process controls precede monitor fallback and occur once when the core suite is active", () => {
  const bgShells = {} as SessionBgShellRegistry
  const processNames = collectCogniaToolDefs({ enabled: { process: true } }).map((d) => d.name)
  for (const dispatchPath of ["anthropic", "ai-sdk"] as const) {
    for (const readTracker of [undefined, fakeTracker]) {
      const names = collectCogniaToolDefs({
        enabled: { process: true, coreFiles: true, lsp: true, codeGraph: true },
        dispatchPath,
        readTracker,
        bgShells,
      }).map((d) => d.name)
      assert.equal(new Set(names).size, names.length)
      if (dispatchPath === "anthropic" || !readTracker) {
        assert.deepEqual(names, [
          ...processNames,
          "bash_output",
          "kill_shell",
          "list_shells",
          "Monitor",
          "monitor_cancel",
          "monitor_list",
          ...(dispatchPath === "ai-sdk" ? ["exit_plan_mode"] : []),
        ])
      } else {
        const coreNames = collectCogniaToolDefs({
          enabled: { coreFiles: true },
          dispatchPath,
          readTracker,
          bgShells,
        }).map((d) => d.name)
        assert.deepEqual(names, [...processNames, ...coreNames])
      }
    }
  }
})

test("the registry gives unsandboxed process tools the session host port resolver", async () => {
  const calls: unknown[] = []
  const defs = collectCogniaToolDefs({
    enabled: { process: true },
    cwd: process.cwd(),
    sessionId: "ports",
    hostRpc: {
      async call(method, params) {
        calls.push([method, params])
        return { COGNIA_PORT: "41000", COGNIA_PORT_COUNT: "10", PORT: "41000" }
      },
    },
  })
  const result = await findTool(defs, "start_process").handler({
    program: "node",
    args: ["-e", "console.log(process.env.PORT)"],
    detached: false,
    timeoutSecs: 10,
  })
  assert.match(firstText(result), /41000/)
  assert.equal(calls.length, 1)
  assert.equal((calls[0] as unknown[])[0], "workspace.portEnv")
})

test("registry filters native definitions before generating the Code SDK declaration", () => {
  process.env.COGNIA_CODE_SANDBOX_LAUNCHER = JSON.stringify(["/usr/bin/env"])
  try {
    for (const dispatchPath of ["ai-sdk", "anthropic"] as const) {
      const defs = collectCogniaToolDefs({
        enabled: { fileExtras: true },
        dispatchPath,
        toolPresentation: "both",
        isToolAllowed: (name) => name === "run_code" || name === "file_search",
        authorizeTool: async (_name, input) => input,
      })
      assert.ok(defs.some((def) => def.name === "run_code"))
      assert.equal(
        defs.some((def) => def.name === "file_info"),
        false
      )
      const code = defs.find((def) => def.name === "run_code")!
      assert.ok(!code.description?.includes("file_info("))
    }
    assert.equal(
      collectCogniaToolDefs({
        enabled: { fileExtras: true },
        toolPresentation: "code",
        isToolAllowed: () => false,
      }).length,
      0
    )
  } finally {
    delete process.env.COGNIA_CODE_SANDBOX_LAUNCHER
  }
})

test("both file tool surfaces register Monitor once with the conversation and workspace", async () => {
  const { createReadTracker } = await import("../state/read-tracker.ts")
  for (const dispatchPath of ["ai-sdk", "anthropic"] as const) {
    const cwd = process.cwd() + "/" + dispatchPath
    const delivery = { sessionId: "conversation", runId: "run" }
    const registered: unknown[] = []
    const defs = collectCogniaToolDefs({
      enabled: { coreFiles: true },
      dispatchPath,
      readTracker: createReadTracker(),
      cwd,
      sessionId: "executor",
      delivery,
      hostRpc: {
        async call(method, params) {
          if (method === "monitors.register") registered.push(params)
          return { id: "monitor", status: method === "monitors.wait" ? "fired" : "waiting" }
        },
      },
    })
    const result = await findTool(defs, "Monitor").handler({ condition: "shell", command: "pwd" })
    assert.match(firstText(result), /condition met/)
    assert.equal(registered.length, 1)
    const params = registered[0] as { delivery: unknown; condition: { cwd: string } }
    assert.deepEqual(params.delivery, delivery)
    assert.equal(params.condition.cwd, cwd)
  }
})
