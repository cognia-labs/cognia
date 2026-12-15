/**
 * @jest-environment node
 */
import type { TranscriptEntry } from "../../agent/transcript"
import { createCliTranslator } from "../i18n"
import type { Cell, ToolCell } from "../state/types"

import { ReplayCells, toolOutputResult, type TranscriptReplayOptions } from "./transcript-replay"

const t = createCliTranslator("en", "cliUiReplay")
const options: TranscriptReplayOptions = { t, collapseTools: true }

function replay(run: (out: ReplayCells) => void, opts = options): Cell[] {
  const out = new ReplayCells(opts)
  out.beginRow(1)
  run(out)
  return out.cells
}

const call = (toolCallId: string, toolName: string, input: unknown) => ({
  type: "tool-call",
  toolCallId,
  toolName,
  input,
})
const result = (toolCallId: string, toolName: string, output: unknown) => ({
  type: "tool-result",
  toolCallId,
  toolName,
  output,
})

describe("toolOutputResult", () => {
  it("shows each provider output the way the live card received it", () => {
    expect(toolOutputResult({ type: "text", value: "ok" }, "Read", t)).toEqual({
      result: "ok",
      isError: false,
    })
    expect(toolOutputResult({ type: "json", value: { a: 1 } }, "x", t)).toEqual({
      result: '{"a":1}',
      isError: false,
    })
    expect(toolOutputResult({ type: "error-text", value: "boom" }, "x", t)).toEqual({
      result: "boom",
      isError: true,
    })
    expect(toolOutputResult({ type: "error-json", value: { code: 2 } }, "x", t)).toEqual({
      result: '{"code":2}',
      isError: true,
    })
    expect(toolOutputResult({ type: "execution-denied" }, "Bash", t)).toEqual({
      result: "Bash was denied.",
      isError: true,
    })
    expect(toolOutputResult({ type: "execution-denied", reason: "policy" }, "Bash", t)).toEqual({
      result: "policy",
      isError: true,
    })
  })

  it("turns rich content back into the MCP blocks the live card rendered", () => {
    const { result: blocks } = toolOutputResult(
      {
        type: "content",
        value: [
          { type: "text", text: "captured" },
          { type: "file", mediaType: "image/png", data: { type: "data", data: "AAAA" } },
          { type: "image-data", mediaType: "image/jpeg", data: "data:image/jpeg;base64,BBBB" },
          { type: "file", mediaType: "image/png", data: { type: "url", url: "https://x/y.png" } },
          { type: "file-url", url: "https://x/doc.pdf" },
        ],
      },
      "shot",
      t
    )
    expect(blocks).toEqual([
      { type: "text", text: "captured" },
      { type: "image", data: "AAAA", mimeType: "image/png" },
      { type: "image", data: "BBBB", mimeType: "image/jpeg" },
      { type: "text", text: "https://x/y.png" },
      { type: "text", text: "https://x/doc.pdf" },
    ])
  })
})

describe("ReplayCells.modelMessages", () => {
  it("interleaves text and settled tool cards as the live turn sealed them", () => {
    const cells = replay((out) => {
      out.modelMessages([
        {
          role: "assistant",
          content: [{ type: "text", text: "Looking." }, call("c1", "Read", { path: "a.ts" })],
        },
        { role: "tool", content: [result("c1", "Read", { type: "text", value: "one\ntwo" })] },
        {
          role: "assistant",
          content: [
            { type: "text", text: "Done" },
            { type: "text", text: "." },
          ],
        },
      ])
      out.reply("Done.", false)
      out.endTurn("done")
    })
    expect(cells).toEqual([
      { id: "r1", kind: "assistant", raw: "Looking." },
      {
        id: "r1.1",
        kind: "tool",
        callKey: "c1",
        toolName: "Read",
        input: { path: "a.ts" },
        status: "done",
        result: "one\ntwo",
        collapsed: true,
      },
      { id: "r1.2", kind: "assistant", raw: "Done." },
    ])
  })

  it("starts cards expanded when the user turned collapsing off", () => {
    const cells = replay(
      (out) => {
        out.modelMessages([{ role: "assistant", content: [call("c1", "Read", {})] }])
        out.endTurn("done")
      },
      { t, collapseTools: false }
    )
    expect((cells[0] as ToolCell).collapsed).toBe(false)
  })

  it("puts images the AI SDK rail moved out of a tool result back on its card", () => {
    const placeholder = (tool: string) => `[image returned by ${tool} — shown in the next message]`
    const cells = replay((out) => {
      out.modelMessages([
        { role: "assistant", content: [call("a", "shot", {}), call("b", "shot", {})] },
        {
          role: "tool",
          content: [
            result("a", "shot", { type: "text", value: `first\n${placeholder("shot")}` }),
            result("b", "shot", {
              type: "content",
              value: [
                { type: "text", text: placeholder("shot") },
                { type: "file", mediaType: "audio/mpeg", data: { type: "data", data: "SND" } },
              ],
            }),
          ],
        },
        {
          role: "user",
          content: [
            { type: "text", text: "Image(s) returned by the tool call(s) above:" },
            { type: "file", mediaType: "image/png", data: { type: "data", data: "IMG1" } },
            { type: "file", mediaType: "image/png", data: { type: "data", data: "IMG2" } },
          ],
        },
      ])
      out.endTurn("done")
    })
    expect((cells[0] as ToolCell).result).toEqual([
      { type: "text", text: "first" },
      { type: "image", data: "IMG1", mimeType: "image/png" },
    ])
    expect((cells[1] as ToolCell).result).toEqual([
      { type: "image", data: "IMG2", mimeType: "image/png" },
      { type: "file", mediaType: "audio/mpeg", data: { type: "data", data: "SND" } },
    ])
  })

  it("shows the tool a deferred-tool proxy ran, as the live stream does", () => {
    const cells = replay((out) => {
      out.modelMessages([
        {
          role: "assistant",
          content: [
            call("p", "call_deferred_tool", { tool_name: "Grep", arguments: { pattern: "x" } }),
          ],
        },
        {
          role: "tool",
          content: [result("p", "call_deferred_tool", { type: "text", value: "hit" })],
        },
      ])
      out.endTurn("done")
    })
    expect(cells[0]).toMatchObject({ toolName: "Grep", input: { pattern: "x" }, result: "hit" })
  })

  it("folds task tools into one todo cell, keeps a failed mutation visible, and shows a plan card", () => {
    const todos = [{ content: "write tests", status: "in_progress", activeForm: "Writing tests" }]
    const cells = replay((out) => {
      out.modelMessages([
        { role: "assistant", content: [call("t1", "TodoWrite", { todos })] },
        { role: "tool", content: [result("t1", "TodoWrite", { type: "text", value: "ok" })] },
        { role: "assistant", content: [call("t2", "TaskUpdate", { taskId: "9" })] },
        {
          role: "tool",
          content: [result("t2", "TaskUpdate", { type: "error-text", value: "no task" })],
        },
        { role: "assistant", content: [call("e", "ExitPlanMode", { plan: "  1. do it  " })] },
        {
          role: "tool",
          content: [result("e", "ExitPlanMode", { type: "text", value: "approved" })],
        },
      ])
      out.endTurn("done")
    })
    expect(cells.map((cell) => cell.kind)).toEqual(["todo", "tool", "plan"])
    expect(cells[0]).toMatchObject({ kind: "todo", todos: [{ content: "write tests" }] })
    expect(cells[1]).toMatchObject({ toolName: "TaskUpdate", status: "error", result: "no task" })
    expect(cells[2]).toMatchObject({ kind: "plan", raw: "1. do it" })
  })

  it("never leaves a card running: an unanswered call ends cancelled", () => {
    const cells = replay((out) => {
      out.modelMessages([{ role: "assistant", content: [call("c", "Bash", { command: "x" })] }])
      out.endTurn("cancelled")
    })
    expect(cells[0]).toMatchObject({
      status: "cancelled",
      result: "Did not finish before the turn ended.",
    })
  })
})

describe("ReplayCells.reply", () => {
  const steps = (out: ReplayCells) =>
    out.modelMessages([
      { role: "assistant", content: [call("c", "Read", {})] },
      { role: "tool", content: [result("c", "Read", { type: "text", value: "x" })] },
      { role: "assistant", content: "draft answer" },
    ])

  it("keeps the trailing text when the stored answer is the same text", () => {
    const cells = replay((out) => {
      steps(out)
      out.reply("draft answer\n", false)
    })
    expect(cells.at(-1)).toMatchObject({ kind: "assistant", raw: "draft answer" })
    expect(cells).toHaveLength(2)
  })

  it("lets a completed turn's stored answer stand in for a rewritten trailing text", () => {
    const cells = replay((out) => {
      steps(out)
      out.reply("final answer", false)
    })
    expect(cells.map((cell) => (cell.kind === "assistant" ? cell.raw : cell.kind))).toEqual([
      "tool",
      "final answer",
    ])
  })

  it("adds an interrupted turn's partial text after its saved steps", () => {
    const cells = replay((out) => {
      steps(out)
      out.reply("half of the next", true)
    })
    expect(cells.map((cell) => (cell.kind === "assistant" ? cell.raw : cell.kind))).toEqual([
      "tool",
      "draft answer",
      "half of the next",
    ])
  })
})

describe("ReplayCells.uiParts", () => {
  it("rebuilds an imported message's tools, reasoning and sources, and names what it cannot show", () => {
    let produced = false
    const cells = replay((out) => {
      produced = out.uiParts([
        { type: "step-start" },
        { type: "reasoning", text: "thinking" },
        { type: "text", text: "Searching." },
        {
          type: "tool-webSearch",
          toolCallId: "w",
          state: "output-available",
          input: { q: "x" },
          output: { hits: 1 },
        },
        {
          type: "dynamic-tool",
          toolName: "Bash",
          toolCallId: "b",
          state: "output-error",
          input: {},
          errorText: "no",
        },
        { type: "source-url", sourceId: "s1", url: "https://a.example", title: "A" },
        { type: "data-progress", data: {} },
      ])
      out.endTurn("done")
    })
    expect(produced).toBe(true)
    expect(cells.map((cell) => cell.kind)).toEqual([
      "thinking",
      "assistant",
      "tool",
      "tool",
      "content-part",
      "notice",
    ])
    expect(cells[2]).toMatchObject({ toolName: "webSearch", status: "done", result: { hits: 1 } })
    expect(cells[3]).toMatchObject({
      toolName: "Bash",
      status: "error",
      result: "no",
      isError: true,
    })
    expect(cells[4]).toMatchObject({
      part: { type: "sources", sources: [{ id: "s1", title: "A", url: "https://a.example" }] },
    })
    expect(cells[5]).toMatchObject({
      message: "This reply also held content the terminal cannot show: data-progress.",
    })
  })

  it("reports producing nothing for parts with no content", () => {
    let produced = true
    replay((out) => {
      produced = out.uiParts([{ type: "step-start" }])
    })
    expect(produced).toBe(false)
  })
})

describe("ReplayCells.user", () => {
  const user = (content: string, parts?: unknown[]): TranscriptEntry => ({
    ts: 1,
    role: "user",
    content,
    ...(parts ? { parts: parts as TranscriptEntry["parts"] } : {}),
  })

  it("lists each attachment by how the turn sent it", () => {
    const cells = replay((out) =>
      out.user(
        user("see @a.png @b.png @c.pdf @d.md @e.bin", [
          { type: "text", text: "see" },
          { type: "file", filename: "a.png", mediaType: "image/png", text: "" },
          { type: "file", filename: "b.png", mediaType: "image/png", text: "OCR words" },
          { type: "file", filename: "c.pdf", mediaType: "application/pdf", text: "" },
          { type: "file", filename: "d.md", mediaType: "text/plain", text: "# notes" },
          { type: "file", mediaType: "application/zip", url: "https://x/e.bin" },
        ]),
        0
      )
    )
    expect(cells).toEqual([
      { id: "r1", kind: "user", text: "see @a.png @b.png @c.pdf @d.md @e.bin", turn: 0 },
      {
        id: "r1.1",
        kind: "notice",
        message:
          "📎 a.png (image), b.png (image, OCR text), c.pdf (PDF), d.md (inlined), unnamed file (application/zip)",
      },
    ])
  })

  it("says when a message named files but kept no record of them", () => {
    const cells = replay((out) => out.user(user("look at @shot.png please"), 0))
    expect(cells[1]).toMatchObject({
      kind: "notice",
      message: "Attachment details for this message were not saved; only its text is shown.",
    })
  })

  it("adds nothing for a message without file references", () => {
    expect(replay((out) => out.user(user("mail me @ noon, me@x.io"), 0))).toHaveLength(1)
  })

  it("localizes what it adds", () => {
    const zh: TranscriptReplayOptions = {
      t: createCliTranslator("zh-CN", "cliUiReplay"),
      collapseTools: true,
    }
    const cells = replay((out) => {
      out.user(user("看 @a.png", [{ type: "file", filename: "a.png", mediaType: "image/png" }]), 0)
      out.missingSteps("elsewhere", "claude-agent-sdk")
    }, zh)
    expect(cells[1]).toMatchObject({ message: "📎 a.png（图片）" })
    expect(cells[2]).toMatchObject({
      message: "此回复的工具步骤保存在其 claude-agent-sdk 会话中，未写入本记录，仅显示其文本。",
      compactMessage: "步骤不在记录中",
    })
  })
})
