import type { ToolCallContext } from "@/lib/modules/manifest-types"
import { bindPersonalOperationOrigin } from "@/lib/execution/personal-operation"
import { backgroundWindow, type WindowRevision } from "./background-window"
import {
  clearComputerUsePipState,
  getComputerUsePipSnapshot,
  getComputerUsePipPresentationIds,
} from "./computer-use-pip"
import { toolFamily } from "./agent-tools"
import { captureWindowTurn, windowToolEntries } from "./window-tools"

const windows = jest.mocked(backgroundWindow)
const binding = () => ({ windowRef: "secretRef", appName: "secretApp" })
afterEach(() => {
  clearComputerUsePipState()
  jest.restoreAllMocks()
})
const scope = { source: "chat" as const, sessionId: "chat", turnId: "turn" }
const observation: WindowRevision = {
  revision: 2,
  turnToken: "secretToken",
  controls: [
    {
      alias: "secretField",
      role: "AXTextField",
      name: "secretName",
      value: "secretText",
      enabled: true,
      action: "setValue",
    },
    { alias: "secretButton", role: "AXButton", enabled: true, action: "click" },
    { alias: "secretResult", role: "AXStaticText", enabled: true },
  ],
}
function context(toolUseId: string, changes: Partial<ToolCallContext> = {}, origin = "local") {
  const call: ToolCallContext = {
    sessionId: scope.sessionId,
    turnId: scope.turnId,
    executionRunId: "run",
    toolUseId,
    outboundAuthorization: { kind: "tool-call", sessionId: scope.sessionId, toolUseId },
    ...changes,
  }
  return bindPersonalOperationOrigin(call, { sessionId: call.sessionId, toolUseId, scope: origin })
}
function authorize(denied: string[] = [], allowFind = false) {
  const finalize = captureWindowTurn("chat", "turn", "run")!
  const options = {
    pluginTools: windowToolEntries([1], allowFind).map(({ name, description, jsonSchema }) => ({
      name,
      description,
      jsonSchema,
      pluginId: "cognia-automation-builtin",
    })),
    disallowedTools: denied,
  }
  finalize(options)
  return options
}
const read = (call = context("read")) =>
  toolFamily.run("desktop_window_read", {}, call) as Promise<{
    ok: boolean
    controls: Array<{ alias: string }>
  }>
const action = (alias: string) => ({
  kind: "setValue",
  alias,
  value: "test",
  goal: { alias, kind: "valueEquals", text: "test" },
})
const act = (args: Record<string, unknown>, call = context("once")) =>
  toolFamily.run("desktop_window_act", args, call)

const effects = [
  ["insertText", "AXTextArea", "documentChanged"],
  ["zoomIn", "AXButton", "pageEnlarged"],
  ["zoomOut", "AXButton", "pageReduced"],
  ["sortByName", "AXButton", "orderChanged"],
] as const

function effectControl(kind: (typeof effects)[number][0], role: string) {
  return {
    alias: "secretControl",
    name: "secretTitle",
    value: "secretValue",
    role,
    action: kind,
    enabled: true,
  }
}

beforeEach(() => {
  jest.resetAllMocks()
  jest.spyOn(backgroundWindow, "selected")
  jest.spyOn(backgroundWindow, "supported")
  jest.spyOn(backgroundWindow, "read")
  jest.spyOn(backgroundWindow, "act")
  jest.spyOn(backgroundWindow, "wait")
  const first = binding()
  windows.selected.mockImplementation(({ slot = 1 }) => (slot === 1 ? first : undefined))
  windows.supported.mockResolvedValue(true)
  windows.read.mockResolvedValue(observation)
  windows.act.mockResolvedValue({ actionId: "secretAction", disposition: "deliveredUnverified" })
  windows.wait.mockResolvedValue({
    status: "matched",
    verified: true,
    revision: { ...observation, revision: 3, turnToken: "secretNext" },
  })
})
it("requires a finalized direct chat grant and a local host dispatch with the same binding, turn and execution", async () => {
  expect((await read()).ok).toBe(false)
  authorize()
  for (const call of [
    context("s", { sessionId: "other" }),
    context("t", { turnId: "other" }),
    context("r", { executionRunId: "other" }),
    context("c", {}, "remote"),
    JSON.parse(JSON.stringify(context("copied"))),
    context("aborted", { signal: AbortSignal.abort() }),
  ])
    expect((await read(call)).ok).toBe(false)
  windows.selected.mockReturnValue(binding())
  expect((await read()).ok).toBe(false)
  expect(windows.read).not.toHaveBeenCalled()
})
it("applies the final manifest ceiling to the MCP and bare spellings", async () => {
  const opts = authorize(["mcp__cognia-plugin-tools__desktop_window_act"])
  expect(opts.pluginTools.map((t) => t.name)).not.toContain("desktop_window_act")
  const { controls } = await read()
  await expect(act(action(controls[0].alias))).resolves.toMatchObject({ ok: false })
  expect(windows.act).not.toHaveBeenCalled()
})

it("declares local effects only for action goals and explains evidence and possible order reversal", () => {
  const [, write, wait] = windowToolEntries()
  expect(write.jsonSchema).toMatchObject({
    properties: {
      kind: { enum: expect.arrayContaining(effects.map(([kind]) => kind)) },
      goal: { properties: { kind: { enum: expect.arrayContaining(["actionEffect"]) } } },
    },
  })
  expect(write.description).toMatch(/caret/i)
  expect(write.description).toMatch(/toggle/i)
  expect(write.description).toMatch(/256 UTF-8 bytes/)
  expect(JSON.stringify(wait.jsonSchema)).not.toContain("actionEffect")
  expect(wait.description).toContain("actionEffect")
})

it.each(effects)(
  "binds %s to a single %s control and verifies its host effect privately",
  async (kind, role, effect) => {
    authorize()
    const control = effectControl(kind, role)
    windows.read.mockResolvedValueOnce({
      ...observation,
      controls: [control, ...observation.controls],
    })
    const result = await read()
    const alias = result.controls[0].alias
    expect(result.controls[0]).toEqual({ alias, role, enabled: true, action: kind })
    expect(JSON.stringify(result)).not.toContain("secret")
    const goal = { kind: "actionEffect", alias }
    const input = { kind, alias, goal, ...(kind === "insertText" ? { value: "secret input" } : {}) }
    await expect(
      toolFamily.run("desktop_window_wait", { goal }, context("standalone"))
    ).resolves.toMatchObject({ ok: false })
    expect(windows.wait).not.toHaveBeenCalled()
    for (const bad of [
      { ...input, goal: { ...goal, alias: result.controls[1].alias } },
      { ...input, goal: { ...goal, text: "secret input" } },
      { ...input, goal: { ...goal, kind: "exists" } },
      { ...input, actionId: "injected" },
      { ...input, value: kind === "insertText" ? "" : "text" },
    ])
      await expect(act(bad)).resolves.toMatchObject({ ok: false })
    expect(windows.act).not.toHaveBeenCalled()
    const outcome = await act(input)
    expect(outcome).toEqual({ ok: true, disposition: "deliveredUnverified" })
    expect(windows.act).toHaveBeenCalledWith(
      scope,
      expect.objectContaining({ revision: 2, turnToken: "secretToken" }),
      { kind, alias: control.alias, ...(kind === "insertText" ? { value: "secret input" } : {}) },
      { kind: "actionEffect", alias: control.alias },
      "once",
      undefined
    )
    expect(pip(1).windowActivity).toEqual({
      slot: 1,
      operation: kind,
      result: "deliveredUnverified",
    })
    expect(JSON.stringify(pip(1))).not.toContain("secret")
    const confirmed = await toolFamily.run("desktop_window_wait", {}, context("wait"))
    expect(windows.wait).toHaveBeenCalledWith(
      scope,
      { kind: "actionEffect", alias: control.alias },
      "secretAction",
      5000,
      undefined
    )
    expect(confirmed).toMatchObject({ ok: true, verified: true, verifiedGoal: "actionEffect" })
    expect(pip(1).windowActivity).toEqual({ slot: 1, operation: "wait", result: effect })
    expect(JSON.stringify([confirmed, pip(1)])).not.toContain("secret")
  }
)

it.each(["  ", "🙂".repeat(64)])(
  "accepts exact insertion bytes and rejects empty, control or oversized text",
  async (value) => {
    authorize()
    windows.read.mockResolvedValueOnce({
      ...observation,
      controls: [effectControl("insertText", "AXTextArea")],
    })
    const {
      controls: [{ alias }],
    } = await read()
    const request = { kind: "insertText", alias, goal: { kind: "actionEffect", alias } }
    for (const invalid of [
      undefined,
      "",
      "x\n",
      "a\t",
      "a\u0000",
      "x\u0080",
      "\ud800",
      "🙂".repeat(64) + "x",
    ])
      await expect(act({ ...request, value: invalid })).resolves.toMatchObject({ ok: false })
    expect(windows.act).not.toHaveBeenCalled()
    await expect(act({ ...request, value })).resolves.toMatchObject({ ok: true })
    expect(windows.act.mock.calls[0][2]).toEqual({
      kind: "insertText",
      alias: "secretControl",
      value,
    })
  }
)

it("does not expose unsupported role/action pairs or disabled local operations", async () => {
  authorize()
  windows.read.mockResolvedValueOnce({
    ...observation,
    controls: [
      effectControl("insertText", "AXButton"),
      effectControl("zoomIn", "AXTextArea"),
      effectControl("sortByName", "AXStaticText"),
      { ...effectControl("zoomOut", "AXButton"), enabled: false },
    ],
  })
  const { controls } = await read()
  expect(controls).toHaveLength(4)
  for (const control of controls) expect(control).not.toHaveProperty("action")
})

it("never turns a missing host receipt into an unbound observation for an action effect", async () => {
  authorize()
  windows.read.mockResolvedValueOnce({
    ...observation,
    controls: [effectControl("zoomIn", "AXButton")],
  })
  const {
    controls: [{ alias }],
  } = await read()
  windows.act.mockResolvedValueOnce({ disposition: "deliveredUnverified", actionId: "" })
  await expect(
    act({ kind: "zoomIn", alias, goal: { kind: "actionEffect", alias } })
  ).resolves.toEqual({ ok: false, disposition: "deliveryUncertain" })
  await expect(toolFamily.run("desktop_window_wait", {}, context("wait"))).resolves.toMatchObject({
    ok: false,
  })
  expect(windows.wait).not.toHaveBeenCalled()
  expect(pip(1).windowActivity?.result).toBe("deliveryUncertain")
})

it.each([false, "false"] as const)(
  "requires explicit verification before claiming a header change (received %p)",
  async (verified) => {
    authorize()
    windows.read.mockResolvedValueOnce({
      ...observation,
      controls: [effectControl("sortByName", "AXButton")],
    })
    const {
      controls: [{ alias }],
    } = await read()
    await expect(
      act({ kind: "sortByName", alias, goal: { kind: "actionEffect", alias } })
    ).resolves.toMatchObject({ ok: true })
    windows.wait.mockResolvedValueOnce({
      status: "matched",
      verified: verified as boolean,
      revision: observation,
    })
    const result = await toolFamily.run("desktop_window_wait", {}, context("wait"))
    expect(result).toMatchObject({ ok: false, status: "matched", verified: false })
    expect(result).not.toHaveProperty("verifiedGoal")
    expect(result).not.toHaveProperty("controls")
    expect(pip(1).windowActivity?.result).toBe("unverified")
  }
)
it("passes only aliases to the model and uses the Host action id and fresh wait token for a second write", async () => {
  authorize()
  const result = await read()
  expect(windows.read).toHaveBeenCalledWith(scope, undefined)
  expect(JSON.stringify(result)).not.toContain("secret")
  const input = action(result.controls[0].alias)
  const output = await act(input)
  expect(output).toEqual({ ok: true, disposition: "deliveredUnverified" })
  expect(windows.act).toHaveBeenCalledWith(
    scope,
    expect.objectContaining({ revision: 2, turnToken: "secretToken" }),
    { kind: "setValue", alias: "secretField", value: "test" },
    { alias: "secretField", kind: "valueEquals", text: "test" },
    "once",
    undefined
  )
  await expect(act(input)).resolves.toMatchObject({ ok: false })
  const signal = new AbortController().signal
  const confirmed = (await toolFamily.run(
    "desktop_window_wait",
    { timeoutMs: 500 },
    context("wait", { signal })
  )) as typeof result
  expect(confirmed).toMatchObject({ status: "matched", verified: true })
  expect(JSON.stringify(confirmed)).not.toContain("secret")
  expect(windows.wait).toHaveBeenCalledWith(
    scope,
    { alias: "secretField", kind: "valueEquals", text: "test" },
    "secretAction",
    500,
    signal
  )
  const click = {
    alias: confirmed.controls[1].alias,
    kind: "click",
    goal: { alias: confirmed.controls[2].alias, kind: "valueContains", text: "test" },
  }
  await expect(act(click, context("second"))).resolves.toMatchObject({
    disposition: "deliveredUnverified",
  })
  expect(windows.act).toHaveBeenLastCalledWith(
    scope,
    expect.objectContaining({ revision: 3, turnToken: "secretNext" }),
    { kind: "click", alias: "secretButton" },
    expect.objectContaining({ alias: "secretResult" }),
    "second",
    undefined
  )
  expect(windows.act).toHaveBeenCalledTimes(2)
})
it("rejects target injection, unsupported input, fabricated aliases and invalid goals before IPC", async () => {
  authorize()
  const { controls } = await read()
  const input = action(controls[0].alias)
  for (const bad of [
    { ...input, processId: 1 },
    { ...input, kind: "focus" },
    { ...input, alias: "secretField" },
    { ...input, value: "中".repeat(86) },
    { ...input, goal: { ...input.goal, kind: "valueContains", text: "" } },
    { ...input, goal: { ...input.goal, windowRef: "A" } },
    { ...input, alias: controls[2].alias },
    { kind: "click", alias: controls[1].alias, goal: { alias: controls[2].alias, kind: "exists" } },
    { ...input, goal: { alias: controls[0].alias, kind: "valueEquals", text: "other" } },
  ])
    await expect(act(bad)).resolves.toMatchObject({ ok: false })
  expect(windows.act).not.toHaveBeenCalled()
})
it.each([
  "USER_DECLINED",
  "WHITELIST_MISS",
  "PERMISSION_DENIED",
  "STALE_ELEMENT",
  "ELEMENT_NOT_FOUND",
  "KILL_SWITCH_ACTIVE",
  "UNSUPPORTED_PLATFORM",
])(
  "reports a Host refusal (%s) as not delivered without forwarding private details or retrying",
  async (code) => {
    authorize()
    const { controls } = await read()
    windows.act.mockRejectedValueOnce(JSON.stringify({ code, reason: "private window name" }))
    await expect(act(action(controls[0].alias))).resolves.toEqual({
      ok: false,
      disposition: "notDelivered",
      code,
    })
    await expect(act(action(controls[0].alias), context("again"))).resolves.toMatchObject({
      ok: false,
    })
    expect(windows.act).toHaveBeenCalledTimes(1)
  }
)
it.each(["INTERNAL", "BACKEND_ERROR", "UNKNOWN"])(
  "keeps delivery uncertain for %s and drops the raw Host message",
  async (code) => {
    authorize()
    const { controls } = await read()
    windows.act.mockRejectedValueOnce(JSON.stringify({ code, message: "private window name" }))
    await expect(act(action(controls[0].alias))).resolves.toEqual({
      ok: false,
      disposition: "deliveryUncertain",
    })
  }
)
it("stops on lost acknowledgment, without leaking host errors or attempting a second write", async () => {
  authorize()
  const { controls } = await read()
  windows.act.mockRejectedValueOnce(new Error("secret filesystem"))
  await expect(act(action(controls[0].alias))).resolves.toEqual({
    ok: false,
    disposition: "deliveryUncertain",
  })
  await read()
  await expect(act(action(controls[0].alias), context("again"))).resolves.toMatchObject({
    ok: false,
  })
  expect(windows.act).toHaveBeenCalledTimes(1)
})
it("never promotes an uncertain delivery to a verified action", async () => {
  authorize()
  const { controls } = await read()
  windows.act.mockResolvedValueOnce({ actionId: "secret", disposition: "deliveryUncertain" })
  await act(action(controls[0].alias))
  await expect(toolFamily.run("desktop_window_wait", {}, context("wait"))).resolves.toMatchObject({
    status: "matched",
    verified: false,
  })
  await expect(act(action(controls[0].alias), context("again"))).resolves.toMatchObject({
    ok: false,
  })
  expect(windows.act).toHaveBeenCalledTimes(1)
})

it("drops an old grant on a newer resolution and rejects a late finalizer", async () => {
  const late = captureWindowTurn("chat", "stale", "stale-run")!
  const options = authorize()
  late(options)
  expect((await read(context("old", { turnId: "stale", executionRunId: "stale-run" }))).ok).toBe(
    false
  )
  expect((await read()).ok).toBe(true)
  authorize(["desktop_window_read", "desktop_window_act", "desktop_window_wait"])
  expect((await read()).ok).toBe(false)
  expect(windows.read).toHaveBeenCalledTimes(1)
})

it("drops impossible writes if observation or verification is excluded", async () => {
  expect(authorize(["desktop_window_wait"]).pluginTools.map((t) => t.name)).toEqual([
    "desktop_window_read",
  ])
  expect(authorize(["desktop_window_read"]).pluginTools).toEqual([])
})

it("ignores a late read after another call or binding replaced the active turn", async () => {
  authorize()
  let resolve!: (revision: WindowRevision) => void
  const started = Promise.withResolvers<void>()
  windows.read.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done
        started.resolve()
      })
  )
  const pending = read()
  await started.promise
  expect((await read(context("other"))).ok).toBe(false)
  windows.selected.mockReturnValue(binding())
  resolve(observation)
  expect((await pending).ok).toBe(false)
  expect(windows.read).toHaveBeenCalledTimes(1)
})

it("retains only the original action goal, cancels with the same signal and stops after timeout", async () => {
  authorize()
  const { controls } = await read()
  const input = action(controls[0].alias)
  await act(input)
  await expect(
    toolFamily.run(
      "desktop_window_wait",
      { goal: { ...input.goal, text: "different" } },
      context("edit")
    )
  ).resolves.toMatchObject({ ok: false })
  expect(windows.wait).not.toHaveBeenCalled()
  windows.wait.mockResolvedValueOnce({ status: "timedOut", verified: false })
  await expect(toolFamily.run("desktop_window_wait", {}, context("wait"))).resolves.toEqual({
    ok: false,
    status: "timedOut",
    verified: false,
  })
  expect((await read()).ok).toBe(false)
  expect(windows.act).toHaveBeenCalledTimes(1)
})

jest.mock("@/lib/execution/personal-sink", () => ({
  ...jest.requireActual("@/lib/execution/personal-sink"),
  readRunPersonalTaint: async () => ({ verified: true, marks: [] }),
}))
it("uses the generated dispatcher and the exact bound attempt through a full search and readback", async () => {
  const { bindToolCallRun } = await import("@/lib/execution/acting-authority")
  const { handlePluginToolExec } = await import("@/lib/plugin/bridge/agent-tool-dispatch")
  authorize()
  bindToolCallRun("chat", "turn", "run", "a1")
  const invoke = async (
    toolUseId: string,
    name: string,
    args: Record<string, unknown>,
    attemptId = "a1"
  ) => {
    const reply = await handlePluginToolExec({
      type: "plugin_tool_exec",
      sessionId: "chat",
      turnId: "turn",
      attemptId,
      toolUseId,
      name,
      args,
    })
    expect(reply.error).toBeUndefined()
    expect(JSON.stringify(reply)).not.toContain("secret")
    return reply.result as { ok: boolean; controls: Array<{ alias: string }> }
  }
  expect(await invoke("wrong", "desktop_window_read", {}, "a2")).toEqual({
    ok: false,
    code: "window_unavailable",
  })
  const initial = await invoke("inspect", "desktop_window_read", {})
  const set = await invoke("set", "desktop_window_act", action(initial.controls[0].alias))
  expect(set).toEqual({ ok: true, disposition: "deliveredUnverified" })
  const next = await invoke("confirm", "desktop_window_wait", {})
  expect(next).toMatchObject({ verified: true, verifiedGoal: "fieldValue" })
  const click = await invoke("press", "desktop_window_act", {
    alias: next.controls[1].alias,
    kind: "click",
    goal: { alias: next.controls[2].alias, kind: "valueContains", text: "test" },
  })
  expect(click).toEqual({ ok: true, disposition: "deliveredUnverified" })
  const result = await invoke("verify", "desktop_window_wait", {})
  expect(result).toMatchObject({
    status: "matched",
    verified: true,
    verifiedGoal: "resultCondition",
  })
  expect(windows.read).toHaveBeenCalledTimes(1)
  expect(windows.act).toHaveBeenCalledTimes(2)
  expect(windows.wait).toHaveBeenCalledTimes(2)
})

describe("a window with several equal controls", () => {
  type Row = { alias: string; role: string; action?: string; unclear?: boolean }
  const label = (alias: string) => ({ alias, role: "AXStaticText", name: "secret", enabled: true })
  const area = { alias: "secretArea", role: "resultArea", enabled: true }
  const [field, button] = observation.controls
  const readRows = async (controls: WindowRevision["controls"], id: string) => {
    windows.read.mockResolvedValueOnce({ ...observation, controls })
    return (await read(context(id))).controls as Row[]
  }
  const press = (rows: Row[], goal: string | undefined, id: string, kind = "valueContains") =>
    act(
      {
        kind: "click",
        alias: rows.find((row) => row.action === "click")!.alias,
        goal: { alias: goal, kind, ...(kind === "exists" ? {} : { text: "test" }) },
      },
      context(id)
    )

  it("does not click while the result could be any of several labels", async () => {
    authorize()
    const labels = [label("secretA"), label("secretB")]
    let rows = await readRows([field, button, ...labels], "many")
    await expect(press(rows, rows[2].alias, "guess")).resolves.toEqual({
      ok: false,
      code: "result_area_needed",
    })
    expect(windows.act).not.toHaveBeenCalled()

    // Nothing was sent, so the turn goes on once a person has framed the result.
    rows = await readRows([field, button, ...labels, area], "framed")
    expect(rows.at(-1)).toEqual({ alias: expect.any(String), role: "resultArea", enabled: true })
    expect(JSON.stringify(rows)).not.toContain("secret")
    const [first, framed] = [rows[2].alias, rows.at(-1)!.alias]
    const invalid = { ok: false, code: "invalid_arguments" }
    await expect(press(rows, first, "label")).resolves.toEqual(invalid)
    await expect(press(rows, framed, "exists", "exists")).resolves.toEqual(invalid)
    await expect(press(rows, framed, "area")).resolves.toMatchObject({ ok: true })
    expect(windows.act).toHaveBeenCalledTimes(1)
    expect(windows.act.mock.calls[0][3]).toEqual({
      alias: "secretArea",
      kind: "valueContains",
      text: "test",
    })
  })

  it("says which controls cannot be told apart, and offers no action on them", async () => {
    authorize()
    const equal = { ...button, action: undefined, unclear: true }
    const rows = await readRows([field, equal, { ...equal, alias: "secretOther" }], "equal")
    expect(rows.map(({ action, unclear }) => [action, unclear])).toEqual([
      ["setValue", undefined],
      [undefined, true],
      [undefined, true],
    ])
  })
})

function twoWindows() {
  const targets = new Map([
    [1, binding()],
    [3, { windowRef: "secretThird", appName: "secretEditor" }],
  ])
  windows.selected.mockImplementation(({ slot = 1 }) => targets.get(slot))
  return targets
}
const readSlot = (slot: number, id = "read" + slot) =>
  toolFamily.run("desktop_window_read", { slot }, context(id)) as ReturnType<typeof read>
const waitSlot = (slot: number) =>
  toolFamily.run("desktop_window_wait", { slot }, context("wait" + slot))
const pip = (slot: number) => getComputerUsePipSnapshot("chat", "strict-window:" + slot)
it("keeps aliases, native goals, verified results and private PiP entries scoped across two apps", async () => {
  twoWindows()
  authorize()
  expect((await read()).ok).toBe(false)
  for (const slot of [0, 2, 4, 5, 1.5]) expect((await readSlot(slot)).ok).toBe(false)
  expect(windows.read).not.toHaveBeenCalled()
  const a = await readSlot(1)
  windows.read.mockResolvedValueOnce({ ...observation, revision: 9, turnToken: "secretThirdToken" })
  const b = await readSlot(3)
  expect(windows.read).toHaveBeenLastCalledWith({ ...scope, slot: 3 }, undefined)
  expect(pip(1).windowActivity).toEqual({ slot: 1, operation: "read", result: "observed" })
  expect(pip(3).windowActivity).toEqual({ slot: 3, operation: "read", result: "observed" })
  const first = action(a.controls[0].alias)
  const second = action(b.controls[0].alias)
  for (const bad of [first, { slot: 3, ...first }, { slot: 3, ...second, goal: first.goal }])
    await expect(act(bad)).resolves.toMatchObject({ ok: false })
  expect(windows.act).not.toHaveBeenCalled()
  await expect(act({ slot: 3, ...second })).resolves.toMatchObject({ ok: true })
  expect(windows.act).toHaveBeenCalledWith(
    { ...scope, slot: 3 },
    expect.objectContaining({ revision: 9, turnToken: "secretThirdToken" }),
    expect.anything(),
    expect.anything(),
    "once",
    undefined
  )
  expect(pip(3).windowActivity?.result).toBe("deliveredUnverified")
  await expect(waitSlot(1)).resolves.toMatchObject({ ok: false })
  await expect(act({ slot: 1, ...first }, context("too-early"))).resolves.toMatchObject({
    ok: false,
  })
  expect(windows.wait).not.toHaveBeenCalled()
  await expect(waitSlot(3)).resolves.toMatchObject({ verified: true })
  expect(pip(3).windowActivity?.result).toBe("fieldUpdated")
  await expect(act({ slot: 1, ...first })).resolves.toMatchObject({ ok: false })
  await expect(act({ slot: 1, ...first }, context("another"))).resolves.toMatchObject({ ok: true })
  await expect(waitSlot(1)).resolves.toMatchObject({ verified: true })
  expect(windows.act).toHaveBeenCalledTimes(2)
  expect(getComputerUsePipPresentationIds("chat")).toHaveLength(2)
  expect(JSON.stringify([a, b, pip(1), pip(3)])).not.toMatch(/secret|\btest\b/i)
})

it("never grants a late target or accepts sibling work after uncertain delivery", async () => {
  const selected = twoWindows()
  authorize()
  const a = await readSlot(1)
  const b = await readSlot(3)
  selected.set(2, binding())
  expect((await readSlot(2)).ok).toBe(false)
  windows.act.mockRejectedValueOnce(new Error("secret"))
  await expect(act({ slot: 3, ...action(b.controls[0].alias) })).resolves.toMatchObject({
    disposition: "deliveryUncertain",
  })
  await expect(
    act({ slot: 1, ...action(a.controls[0].alias) }, context("next"))
  ).resolves.toMatchObject({ ok: false })
  expect(pip(3).windowActivity?.result).toBe("deliveryUncertain")
  expect(windows.act).toHaveBeenCalledTimes(1)
})

it("does not silently redirect an omitted slot when only W3 remains and serializes concurrent prompts", async () => {
  const targets = twoWindows()
  targets.delete(1)
  authorize()
  expect((await read()).ok).toBe(false)
  const waiting = Promise.withResolvers<WindowRevision>()
  const started = Promise.withResolvers<void>()
  windows.read.mockImplementationOnce(() => {
    started.resolve()
    return waiting.promise
  })
  const pending = readSlot(3)
  await started.promise
  expect(pip(3).phase).toBe("running")
  expect((await readSlot(3, "overlap")).ok).toBe(false)
  waiting.resolve(observation)
  expect((await pending).ok).toBe(true)
  expect(windows.read).toHaveBeenCalledTimes(1)
})

it.each(["timedOut", "cancelled"] as const)(
  "keeps an uncertain delivery visible after a %s wait",
  async (status) => {
    authorize()
    const { controls } = await read()
    windows.act.mockResolvedValueOnce({ actionId: "private", disposition: "deliveryUncertain" })
    await act(action(controls[0].alias))
    windows.wait.mockResolvedValueOnce({ status, verified: false })
    await expect(waitSlot(1)).resolves.toMatchObject({ status, verified: false })
    expect(pip(1).windowActivity?.result).toBe("deliveryUncertain")
  }
)

it("reserves schemas without granting access before a deferred run passes its admission check", async () => {
  const opts = { ...authorize(), personalEgressFenced: true }
  const finalize = captureWindowTurn("chat", "turn", "run")!
  finalize(opts, true)
  expect((await read()).ok).toBe(false)
  expect(opts.pluginTools.some((t) => t.name === "desktop_window_read")).toBe(true)
  finalize(opts)
  expect(opts.pluginTools).toHaveLength(0)
  expect((await read()).ok).toBe(false)
  const retry = { ...authorize(), personalEgressFenced: true }
  const admit = captureWindowTurn("chat", "turn", "run")!
  admit(retry, true)
  retry.personalEgressFenced = false
  admit(retry)
  expect((await read()).ok).toBe(true)
})
it("allows local content matching only on an advertised read, isolates slots and projects counts to PiP and chat separately", async () => {
  const targets = twoWindows()
  const find = jest.spyOn(backgroundWindow, "find")
  const query = (slot: number, findText: string) =>
    toolFamily.run("desktop_window_read", { slot, findText }, context("content" + slot))
  authorize()
  expect(await query(3, "secretQuery")).toMatchObject({ ok: false })
  authorize([], true)
  for (const q of ["", "  ", "a\t", "蓝".repeat(86)])
    expect(await query(3, q)).toMatchObject({ ok: false })
  expect(await query(2, "secretQuery")).toMatchObject({ ok: false })
  expect(find).not.toHaveBeenCalled()
  const a = await readSlot(1)
  const b = await readSlot(3)
  find.mockResolvedValueOnce({ status: "matched", matchCount: 2, raw: "secretLabel" } as never)
  expect(await query(3, "secretQuery")).toEqual({
    ok: true,
    source: "accessibleContent",
    status: "matched",
    matchCount: 2,
  })
  expect(find).toHaveBeenCalledWith({ ...scope, slot: 3 }, "secretQuery", undefined)
  expect(pip(3).windowActivity).toEqual({ slot: 3, operation: "find", result: "contentMatched" })
  expect(JSON.stringify(pip(3))).not.toMatch(/secret|matchCount/)
  expect(await act({ slot: 3, ...action(b.controls[0].alias) })).toMatchObject({ ok: false })
  expect(await act({ slot: 1, ...action(a.controls[0].alias) })).toMatchObject({ ok: true })
  expect(await query(3, "secretQuery")).toMatchObject({ ok: false })
  expect(find).toHaveBeenCalledTimes(1)
  await waitSlot(1)
  find.mockResolvedValueOnce({ status: "noMatch", matchCount: 0 })
  expect(await query(1, "missing")).toMatchObject({ ok: true, status: "noMatch", matchCount: 0 })
  expect(pip(1).windowActivity?.result).toBe("noMatch")
  find.mockResolvedValueOnce({ status: "inconclusive", matchCount: 0 })
  expect(await query(3, "short")).toEqual({
    ok: false,
    source: "accessibleContent",
    status: "inconclusive",
  })
  expect(pip(3).windowActivity?.result).toBe("inconclusive")
  targets.clear()
})
it("retains the original selection when a Space hides it without authorizing a retry or leaking errors", async () => {
  authorize()
  windows.read.mockRejectedValueOnce(
    JSON.stringify({ code: "PERMISSION_DENIED", reason: "Strict window temporarily unavailable" })
  )
  expect(await read()).toEqual({ ok: false, code: "window_temporarily_unavailable" })
  expect(pip(1).windowActivity?.result).toBe("windowUnavailable")
  expect((await read()).ok).toBe(false)
  expect(windows.read).toHaveBeenCalledTimes(1)
  authorize()
  expect((await read()).ok).toBe(true)
})
