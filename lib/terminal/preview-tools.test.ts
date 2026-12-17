import { bindPreviewTools, previewToolEntries, runPreviewTool } from "./preview-tools"
import type { ToolCallContext } from "@/lib/modules/manifest-types"

const call = {
  sessionId: "s1",
  turnId: "turn1",
  toolUseId: "call1",
  signal: new AbortController().signal,
} as ToolCallContext
const action = "terminal_browser_action"
const open = "terminal_browser_open"
it("keeps registrations tied to one session, one active turn and one preview", async () => {
  const execute = jest.fn(async () => ({ ok: true }))
  const old = bindPreviewTools("s1", "first", execute)
  const clear = bindPreviewTools("s1", "second", execute)
  old()
  try {
    expect(previewToolEntries("other")).toEqual([])
    expect(previewToolEntries("s1").map((t) => t.name)).toEqual([open, action])
    const args = { previewId: "second", action: "snapshot" }
    for (const scope of [
      { sessionId: "other" },
      { turnId: undefined },
      { signal: AbortSignal.abort() },
      { signal: undefined },
    ]) {
      expect(await runPreviewTool(action, args, { ...call, ...scope })).toMatchObject({ ok: false })
    }
    for (const params of [
      { ...args, previewId: "first" },
      { ...args, action: "eval" },
      { ...args, argv: [] },
      { ...args, targetId: "other" },
      { ...args, action: "click", ref: "--help" },
      { ...args, action: "fill", ref: "@e2" },
      { ...args, value: "x" },
    ]) {
      expect(await runPreviewTool(action, params, call)).toMatchObject({ ok: false })
    }
    for (const params of [
      {},
      { path: "a", url: "https://local.test" },
      { url: "file:///tmp/a" },
      { path: "https://test.com" },
      { path: "index.html", target: "foo" },
    ]) {
      expect(await runPreviewTool(open, params, call)).toMatchObject({ ok: false })
    }
    expect(execute).not.toHaveBeenCalled()
    expect(await runPreviewTool(action, args, call)).toEqual({ ok: true })
    expect(await runPreviewTool(open, { path: "a.html" }, call)).toEqual({ ok: true })
  } finally {
    clear()
  }
  expect(previewToolEntries("s1")).toEqual([])
})
