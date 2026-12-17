import {
  realpath,
  mkdtemp,
  writeFile,
  rm,
  readFile,
  symlink,
  mkdir,
  readdir,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { pathToFileURL } from "node:url"
import { makeConfiguredCliPluginToolHandle } from "../../agent/configured-plugin-tool-handle"
import { createHostToolExecutor } from "../../agent/tool-host/host-tools"
import { visibleHostTools } from "../../agent/tool-host/policy"
import type { SendOptions } from "@cognia/agent-config-types"
import path from "node:path"
import { previewToolEntries, runPreviewTool } from "@/lib/terminal/preview-tools"
import { sandboxSessionRuntime } from "@/lib/sandbox/session-runtime"
import { DEFAULT_RESOLVED_CONFIG } from "../../config/schema"
import { registerAgentPreview } from "./preview-agent"
import type { ToolCallContext } from "@/lib/modules/manifest-types"

let cwd: string
const binding = {
  browser: "123-1",
  tab: 1,
  active: true,
  targetId: "abcd",
  url: "https://example.org/",
}
const previewId = "preview-one"
const action = "terminal_browser_action"
const signal = new AbortController().signal
const call = { sessionId: "s", turnId: "t", toolUseId: "u", signal } as ToolCallContext
const act = (args: Record<string, unknown>, signalOverride = signal) =>
  runPreviewTool(action, { previewId, ...args }, { ...call, signal: signalOverride })
let close: () => void
beforeEach(async () => {
  cwd = await mkdtemp(path.join(await realpath(tmpdir()), "cli-preview-"))
  await sandboxSessionRuntime.bindSession({
    sessionId: "s",
    binding: { shellTier: "os", computerTarget: "local" },
    policy: { network: "allowlist", networkAllowlist: ["example.org"] },
    confine: null,
    sandboxEnabled: true,
    computerUseEnabled: false,
    workspaceRoot: cwd,
  })
})
afterEach(async () => {
  close?.()
  await sandboxSessionRuntime.releaseSession("s")
  await rm(cwd, { recursive: true, force: true })
})
it("reaches the same approved local preview through the generated module dispatcher and the external tool host", async () => {
  const config = { ...DEFAULT_RESOLVED_CONFIG, cwd }
  const sandboxRuntimeRef = await sandboxSessionRuntime.bindSession({
    sessionId: "s",
    binding: { shellTier: "os", computerTarget: "local" },
    policy: config.sandbox?.policy ?? null,
    confine: null,
    sandboxEnabled: true,
    computerUseEnabled: false,
    workspaceRoot: cwd,
  })
  const file = path.join(cwd, "index.html")
  await writeFile(file, "<main>Test</main>")
  const approve = jest.fn(async () => ({ decision: "allow" as const }))
  const run = jest.fn(async (args: string[]) =>
    args.includes("snapshot") ? snapshot("page text", {}) : ""
  )
  close = registerAgentPreview(
    {
      sessionId: "s",
      config,
      result: { cwd, target: file, binding: { ...binding, url: pathToFileURL(file).href } },
      approve,
      invalidate: jest.fn(),
    },
    { id: previewId, validate: async () => true, ready: async () => true, run }
  )
  const options = { pluginTools: previewToolEntries("s") } as unknown as SendOptions
  expect(visibleHostTools(options)).toContain(action)
  expect(visibleHostTools({ ...options, permissionMode: "plan" })).toEqual([])
  const handle = makeConfiguredCliPluginToolHandle(config)
  const scope = { turnId: "turn", attemptId: "attempt", abortSignal: signal, sandboxRuntimeRef }
  const args = { action: "snapshot", previewId }
  const builtin = await handle({
    type: "plugin_tool_exec",
    sessionId: "s",
    toolUseId: "b1",
    name: action,
    args,
    ...scope,
  })
  expect(builtin).toMatchObject({ result: { ok: true, text: "page text" } })
  const external = createHostToolExecutor({ sessionId: "s", handle, getTurnScope: () => scope })
  expect(await external(action, args)).toEqual({ result: { ok: true, text: "page text" } })
  expect(approve).toHaveBeenCalledTimes(4)
  const background = createHostToolExecutor({ sessionId: "s", handle })
  expect(await background(action, args)).toMatchObject({ result: { ok: false } })
  expect(await external("terminal_browser_open", { url: binding.url })).toMatchObject({
    result: { ok: false },
  })
  expect(approve).toHaveBeenCalledTimes(4)
})
it("accepts an active built-in session reference and rejects another generation", async () => {
  const { approve } = setup()
  const request = (sandboxRuntimeRef: string) =>
    runPreviewTool(action, { action: "snapshot", previewId }, { ...call, sandboxRuntimeRef })
  expect(await request(sandboxSessionRuntime.activeRefForSession("s")!)).toMatchObject({ ok: true })
  expect(await request("unbound")).toMatchObject({ ok: false })
  expect(approve).toHaveBeenCalledTimes(2)
})
it("withholds the snapshot on cancellation during release", async () => {
  const { run } = setup()
  const turn = new AbortController()
  run.mockImplementation(async (args) => {
    if (args.includes("done")) turn.abort()
    return snapshot()
  })
  expect(await act({ action: "snapshot" }, turn.signal)).toMatchObject({ ok: false })
  expect(previewToolEntries("s")).toEqual([])
})
const button = { role: "button", name: "Submit" }
function snapshot(
  text = '- button "Submit" [ref=e1]',
  refs: Record<string, typeof button> = { e1: button }
) {
  return JSON.stringify({ success: true, data: { snapshot: text, refs } })
}

function setup() {
  const approve = jest.fn(async () => ({ decision: "allow" as "allow" | "deny" }))
  const validate = jest.fn(async () => true)
  const run = jest.fn(async (args: string[]): Promise<string> =>
    args.includes("snapshot") ? snapshot() : ""
  )
  const ready = jest.fn(async () => true)
  const open = jest.fn(async () => ({ cwd, target: binding.url, binding }))
  const invalidate = jest.fn()
  close = registerAgentPreview(
    {
      sessionId: "s",
      config: {
        ...DEFAULT_RESOLVED_CONFIG,
        cwd,
        sandbox: {
          enabled: true,
          policy: { network: "allowlist", networkAllowlist: ["example.org"] },
        },
      },
      result: { cwd, target: binding.url, binding },
      approve,
      invalidate,
    },
    { id: previewId, validate, ready, run, open }
  )
  return { approve, validate, ready, run, open, invalidate }
}
it("requires distinct read and sharing decisions, only operates on the confirmed target and releases it", async () => {
  const { approve, run } = setup()
  expect(await act({ action: "snapshot" })).toMatchObject({
    ok: true,
    text: expect.stringContaining("Submit"),
  })
  expect(approve).toHaveBeenCalledTimes(2)
  expect(approve).toHaveBeenCalledWith(
    expect.objectContaining({
      requiresHumanApproval: true,
      requiresPerCallApproval: true,
      defaultToNo: true,
      suppressAlwaysAllowRule: true,
    }),
    expect.anything()
  )
  expect(run.mock.calls.map(([args]) => args)).toEqual([
    ["action", "--target", "abcd", "--", "snapshot", "--json"],
    ["action", "--target", "abcd", "done"],
  ])
  expect(await act({ action: "click", ref: "@e2" })).toMatchObject({ ok: false })
  expect(await act({ action: "click", ref: "@e1" })).toMatchObject({ ok: true })
  expect(run.mock.calls.at(-3)?.[0]).toEqual([
    "action",
    "--target",
    "abcd",
    "--",
    "snapshot",
    "--json",
  ])
  expect(run.mock.calls.at(-2)?.[0]).toEqual([
    "action",
    "--target",
    "abcd",
    "--",
    "find",
    "role",
    "button",
    "click",
    "--name",
    "Submit",
    "--exact",
  ])
  expect(await act({ action: "click", ref: "@e1" })).toMatchObject({ ok: false })
})
it("matches the exact shared element across independent browser processes", async () => {
  const { run, approve } = setup()
  const json = snapshot('- heading "Preview" [level=1, ref=e1]\n- textbox "Name" [ref=e3]', {
    e1: { role: "heading", name: "Preview" },
    e3: { role: "textbox", name: "Name" },
  })
  run.mockImplementation(async (args) => (args.includes("snapshot") ? json : ""))
  expect(await act({ action: "snapshot" })).toMatchObject({ ok: true })
  expect(await act({ action: "click", ref: "@e1" })).toMatchObject({ ok: true })
  expect(await act({ action: "snapshot" })).toMatchObject({ ok: true })
  expect(await act({ action: "fill", ref: "@e3", value: "Proof" })).toMatchObject({ ok: true })
  expect(run.mock.calls.at(-2)?.[0]).toEqual([
    "action",
    "--target",
    "abcd",
    "--",
    "find",
    "role",
    "textbox",
    "fill",
    "Proof",
    "--name",
    "Name",
    "--exact",
  ])
  expect(approve.mock.calls.at(-1)).toEqual([
    expect.objectContaining({
      description: expect.stringContaining("Proof"),
      input: expect.objectContaining({ ref: "@e3", name: "Name", value: "Proof" }),
    }),
    expect.anything(),
  ])
})

it.each<Record<string, typeof button>>([
  { e1: { ...button, name: "Changed" } },
  { e1: button, e2: button },
  { e1: { ...button, name: "--flag" } },
  { e1: { ...button, name: "" } },
  { e1: { ...button, role: "link" } },
])("refuses stale or ambiguous targets without clicking", async (replacement) => {
  const { run } = setup()
  expect(await act({ action: "snapshot" })).toMatchObject({ ok: true })
  run.mockResolvedValueOnce(snapshot("changed", replacement))
  expect(await act({ action: "click", ref: "@e1" })).toMatchObject({ ok: false })
  expect(run.mock.calls.some(([args]) => args.includes("click"))).toBe(false)
})

it("rejects stale tabs after approval and removes the exposed operations", async () => {
  const { run, validate } = setup()
  validate.mockResolvedValueOnce(true).mockResolvedValue(false)
  expect(await act({ action: "snapshot" })).toMatchObject({ ok: false })
  expect(run).not.toHaveBeenCalled()
  expect(previewToolEntries("s")).toEqual([])
})
it("never returns denied or sensitive text and never exposes command output on failure", async () => {
  const { approve, run } = setup()
  approve.mockResolvedValueOnce({ decision: "deny" })
  expect(await act({ action: "snapshot" })).toMatchObject({ ok: false })
  expect(run).not.toHaveBeenCalled()
  approve.mockResolvedValueOnce({ decision: "allow" }).mockResolvedValueOnce({ decision: "deny" })
  expect(await act({ action: "snapshot" })).toMatchObject({ ok: false })
  run.mockResolvedValueOnce(snapshot("private@example.com", {}))
  expect(await act({ action: "snapshot" })).toMatchObject({ ok: false })
  expect(approve).toHaveBeenCalledTimes(4)
})
it("cancels pending permission and refuses a parallel operation", async () => {
  const { approve, run } = setup()
  const turn = new AbortController()
  approve.mockImplementationOnce(async () => {
    expect(await act({ action: "snapshot" })).toMatchObject({ ok: false })
    turn.abort()
    return { decision: "allow" }
  })
  expect(await act({ action: "snapshot" }, turn.signal)).toMatchObject({ ok: false })
  expect(run).not.toHaveBeenCalled()
  expect(previewToolEntries("s")).toEqual([])
})
it("refuses setup side effects or an unapproved open and reuses the manual target checks", async () => {
  const { open, approve, ready } = setup()
  const request = (args: Record<string, string>) =>
    runPreviewTool("terminal_browser_open", args, call)
  expect(await request({ path: "../escape" })).toMatchObject({ ok: false })
  expect(await request({ url: "https://blocked.test" })).toMatchObject({ ok: false })
  expect(approve).not.toHaveBeenCalled()
  approve.mockResolvedValueOnce({ decision: "deny" })
  expect(await request({ url: binding.url })).toMatchObject({ ok: false })
  expect(open).not.toHaveBeenCalled()
  expect(await request({ url: binding.url })).toMatchObject({ ok: true, previewId })
  ready.mockResolvedValue(false)
  expect(await request({ url: binding.url })).toMatchObject({ ok: false })
  expect(open).toHaveBeenCalledTimes(1)
  expect(open).toHaveBeenCalledWith(expect.anything(), expect.anything(), { bind: true })
})
it("uses a private workspace directory, rejects a linked cache, and cleans partial outputs", async () => {
  const { run } = setup()
  const cache = path.join(cwd, ".cache")
  await symlink(cwd, cache)
  expect(await act({ action: "screenshot" })).toMatchObject({ ok: false })
  expect(run).not.toHaveBeenCalled()
  await rm(cache)
  await mkdir(cache)
  run.mockImplementation(async (args) => {
    if (args.includes("screenshot")) await writeFile(args.at(-1)!, "image")
    return ""
  })
  const result = (await act({ action: "screenshot" })) as { file: string }
  expect(await readFile(path.resolve(cwd, result.file), "utf8")).toEqual("image")
  expect(result.file.startsWith(".cache/")).toBe(true)
  run.mockImplementationOnce(async (args) => {
    await writeFile(args.at(-1)!, "image")
    throw new Error("private data")
  })
  expect(await act({ action: "screenshot" })).toMatchObject({ ok: false })
  expect(await readdir(cache)).toHaveLength(1)
})
