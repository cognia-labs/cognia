/**
 * @jest-environment node
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import type { SendContentBlock } from "@cognia/agent-config-types"
import type { CaptureStreamEvent } from "@/lib/ai/agent/execution/capture-types"

import { buildAttachmentContent } from "../../agent/attachments/build"
import { encodeImageBlock } from "../../agent/image-input"
import { createTurnHistory } from "../../agent/personal-history"
import {
  appendTranscript,
  iterStoredTranscript,
  sessionTranscriptPath,
  type TranscriptEntry,
} from "../../agent/transcript"
import { DEFAULT_RESOLVED_CONFIG, type ResolvedConfig } from "../../config/schema"
import { resolveHome } from "../../config/load"
import { createCliTranslator } from "../i18n"
import { formatAttachmentNotice } from "../runtime/attachment-notice"
import { captureEventToActions } from "../state/event-mapper"
import { createInitialState } from "../state/initial"
import { tuiReducer } from "../state/reducer"
import type { Cell, TuiAction, TuiState } from "../state/types"

import {
  replayTranscriptBatches,
  transcriptToCells,
  type TranscriptReplayOptions,
} from "./transcript"

const options: TranscriptReplayOptions = {
  t: createCliTranslator("en", "cliUiReplay"),
  collapseTools: true,
}

const NOT_SAVED = "This reply was saved without its tool steps; only its text is shown."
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
const text = (value: string) => ({ type: "text", text: value })
const reply = (content: string, runtimeHistory?: Record<string, unknown>, extra = {}) =>
  ({
    ts: 2,
    role: "assistant",
    content,
    meta: { ...extra, ...(runtimeHistory ? { runtimeHistory } : {}) },
  }) as TranscriptEntry
const user = (content: string): TranscriptEntry => ({ ts: 1, role: "user", content })
const kinds = (cells: Cell[]) =>
  cells.map((cell) =>
    cell.kind === "user"
      ? `user:${cell.text}`
      : cell.kind === "assistant"
        ? `assistant:${cell.raw}`
        : cell.kind === "tool"
          ? `tool:${cell.toolName}:${cell.status}`
          : cell.kind === "notice"
            ? `notice:${cell.message}`
            : cell.kind
  )

describe("transcriptToCells", () => {
  it("marks a reply that kept only its text, with deterministic ids", () => {
    const entries: TranscriptEntry[] = [
      { ts: 1, role: "user", content: "hi" },
      { ts: 2, role: "assistant", content: "hello" },
      { ts: 3, role: "system", content: "resumed" },
    ]
    expect(transcriptToCells(entries, options)).toEqual([
      { id: "r0", kind: "user", text: "hi", turn: 0 },
      { id: "r1", kind: "notice", message: NOT_SAVED, compactMessage: "Steps not saved" },
      { id: "r1.1", kind: "assistant", raw: "hello" },
      { id: "r2", kind: "notice", message: "resumed" },
    ])
  })

  it("keeps an interrupted tool-only reply instead of dropping it", () => {
    const entries = [
      user("build it"),
      reply(
        "",
        { version: 1, runtime: "claude-agent-sdk", provider: "anthropic", sdkSessionId: "sdk-1" },
        { interrupted: true }
      ),
      user("again"),
    ]
    expect(kinds(transcriptToCells(entries, options))).toEqual([
      "user:build it",
      "notice:This reply's tool steps are kept in its claude-agent-sdk session, not in this transcript; only its text is shown.",
      "notice:Turn stopped by user.",
      "user:again",
    ])
    expect(transcriptToCells(entries, options)[2]).toMatchObject({ tone: "interrupted" })
  })

  it("rebuilds a delta row's steps, giving a failed turn's steps to its own prompt", () => {
    const entries = [
      user("first"),
      user("second"),
      reply("done", {
        version: 2,
        runtime: "ai-sdk",
        provider: "openai",
        base: "abc",
        addedMessages: [
          { role: "user", content: "first" },
          { role: "assistant", content: [call("a", "Read", { path: "x" })] },
          { role: "tool", content: [result("a", "Read", { type: "text", value: "x" })] },
          { role: "user", content: [text("<twin-context/>"), text("second")] },
          { role: "assistant", content: [call("b", "Bash", { command: "ls" })] },
          { role: "tool", content: [result("b", "Bash", { type: "text", value: "a b" })] },
          { role: "assistant", content: [text("done")] },
        ],
      }),
    ]
    expect(kinds(transcriptToCells(entries, options))).toEqual([
      "user:first",
      "tool:Read:done",
      "user:second",
      "tool:Bash:done",
      "assistant:done",
    ])
  })

  it("takes only the latest turn from a full checkpoint an older CLI wrote", () => {
    const earlier = [
      { role: "system", content: "policy" },
      { role: "user", content: "one" },
      { role: "assistant", content: [call("a", "Read", {})] },
      { role: "tool", content: [result("a", "Read", { type: "text", value: "r" })] },
      { role: "assistant", content: "first answer" },
    ]
    const entries = [
      user("one"),
      reply("first answer", {
        version: 1,
        runtime: "ai-sdk",
        provider: "openai",
        messages: earlier,
      }),
      user("two\nlines"),
      reply("second answer", {
        version: 1,
        runtime: "ai-sdk",
        provider: "openai",
        messages: [
          ...earlier,
          { role: "user", content: 'two\nlines\n\n<file path="a.md">\nnotes\n</file>' },
          { role: "assistant", content: [call("b", "Grep", { pattern: "x" })] },
          { role: "tool", content: [result("b", "Grep", { type: "json", value: ["a.ts"] })] },
          { role: "assistant", content: "second answer" },
        ],
      }),
    ]
    const cells = transcriptToCells(entries, options)
    expect(kinds(cells)).toEqual([
      "user:one",
      "tool:Read:done",
      "assistant:first answer",
      "user:two\nlines",
      "tool:Grep:done",
      "assistant:second answer",
    ])
    expect(cells[4]).toMatchObject({ result: '["a.ts"]' })
  })

  it("marks a full checkpoint whose turn was compacted away", () => {
    const entries = [
      user("fix it"),
      reply("fixed", {
        version: 1,
        runtime: "ai-sdk",
        provider: "openai",
        messages: [
          {
            role: "user",
            content: '<conversation-summary v="1">\nwork so far\n</conversation-summary>',
          },
          { role: "assistant", content: "fixed" },
        ],
      }),
    ]
    expect(kinds(transcriptToCells(entries, options))).toEqual([
      "user:fix it",
      "notice:This reply's tool steps were compacted away before it was saved; only its text is shown.",
      "assistant:fixed",
    ])
  })

  it("reads a delta whose prompt a middleware rewrote as the turn's own messages", () => {
    const entries = [
      user("raw prompt"),
      reply("ok", {
        version: 2,
        runtime: "ai-sdk",
        provider: "openai",
        base: "abc",
        addedMessages: [
          { role: "user", content: "rewritten prompt" },
          { role: "assistant", content: [text("checking"), call("a", "Read", {})] },
          { role: "tool", content: [result("a", "Read", { type: "text", value: "r" })] },
          { role: "assistant", content: "ok" },
        ],
      }),
    ]
    expect(kinds(transcriptToCells(entries, options))).toEqual([
      "user:raw prompt",
      "assistant:checking",
      "tool:Read:done",
      "assistant:ok",
    ])
  })

  it("replays an imported row's parts instead of their text serialization", () => {
    const entries: TranscriptEntry[] = [
      user("hi"),
      {
        ts: 2,
        role: "assistant",
        content: "[tool: Read] path=a\nAnswer",
        parts: [
          {
            type: "dynamic-tool",
            toolName: "Read",
            toolCallId: "r",
            state: "output-available",
            input: { path: "a" },
            output: "file",
          },
          { type: "text", text: "Answer" },
        ] as TranscriptEntry["parts"],
      },
    ]
    expect(kinds(transcriptToCells(entries, options))).toEqual([
      "user:hi",
      "tool:Read:done",
      "assistant:Answer",
    ])
  })

  it("does not claim a runtime session for a history that references none", () => {
    const entries = [user("q"), reply("a", { version: 1, runtime: "ai-sdk", provider: "openai" })]
    expect(kinds(transcriptToCells(entries, options))[1]).toBe(`notice:${NOT_SAVED}`)
  })

  it("returns [] for an empty transcript", () => {
    expect(transcriptToCells([], options)).toEqual([])
  })
})

describe("resume round trip", () => {
  const PNG =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
  const config: ResolvedConfig = { ...DEFAULT_RESOLVED_CONFIG, cwd: "/work" }
  let root: string

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-replay-"))
  })
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

  it("shows after /resume the steps and attachments the live turns showed", async () => {
    const home = resolveHome({ COGNIA_HOME: path.join(root, "home") }, os.homedir())
    const cwd = path.join(root, "work")
    fs.mkdirSync(cwd, { recursive: true })
    fs.writeFileSync(path.join(cwd, "shot.png"), Buffer.from(PNG, "base64"))
    const sessionId = "s_replay"
    const history = createTurnHistory(home, sessionId)
    let now = 1_000
    const save = async (entry: Omit<TranscriptEntry, "ts">) =>
      appendTranscript(home, sessionId, entry, history.fs, now++)

    let live: TuiState = createInitialState(config, sessionId)
    const dispatch = (...actions: TuiAction[]) => {
      for (const action of actions) live = tuiReducer(live, action)
    }
    const stream = (...events: CaptureStreamEvent[]) =>
      dispatch(...events.flatMap((event) => captureEventToActions(event)))

    // Turn 1: an image attachment, prose around four tools (one a task tool,
    // one returning an image, one failing), on the AI SDK rail.
    const prompt1 = "what is in @shot.png? then fix the lint error"
    const built = await buildAttachmentContent(prompt1, cwd, {
      provider: "openai",
      model: "gpt-4o",
      isAnthropic: false,
      persistSource: async () => undefined,
      resolveImageRef: async (ref, base) => {
        const block = encodeImageBlock(ref, base)
        return block ? { kind: "block", block } : { kind: "failed" }
      },
    })
    expect(built.attachmentParts).toHaveLength(1)
    await history.prepare()
    await save({
      role: "user",
      content: prompt1,
      schemaVersion: 1,
      parts: [{ type: "text", text: prompt1 }, ...built.attachmentParts!],
    })
    const todos = [{ content: "Fix lint", status: "in_progress", activeForm: "Fixing lint" }]
    const placeholder = "[image returned by mcp__browser__screenshot — shown in the next message]"
    dispatch({ type: "TURN_START", prompt: prompt1, turn: 0 })
    dispatch({
      type: "NOTICE",
      message: formatAttachmentNotice({
        imageCount: built.imageCount,
        documentCount: built.documentCount,
        injectedFiles: built.injectedFiles,
        ocr: built.ocr,
        failed: built.failed,
        skipped: built.skipped,
      })!,
    })
    stream(
      { type: "text-delta", delta: "Let me look." },
      { type: "tool-call", id: "call_1", toolName: "Read", input: { file_path: "src/a.ts" } },
      { type: "tool-result", id: "call_1", toolName: "Read", result: "const a = 1\nexport { a }" },
      { type: "tool-call", id: "call_2", toolName: "TodoWrite", input: { todos } },
      { type: "tool-result", id: "call_2", toolName: "TodoWrite", result: "Todos updated" },
      { type: "tool-call", id: "call_3", toolName: "mcp__browser__screenshot", input: {} },
      {
        type: "tool-result",
        id: "call_3",
        toolName: "mcp__browser__screenshot",
        result: [
          { type: "text", text: "captured" },
          { type: "image", data: PNG, mimeType: "image/png" },
        ],
      },
      { type: "tool-call", id: "call_4", toolName: "Bash", input: { command: "pnpm lint" } },
      { type: "tool-result", id: "call_4", toolName: "Bash", result: "exit code 1", isError: true },
      { type: "text-delta", delta: "Fixed the import." }
    )
    dispatch({
      type: "TURN_COMMIT",
      result: {
        text: "Fixed the import.",
        messageId: "m1",
        a2uiSurfaces: {},
        a2uiSurfaceOrder: [],
      },
    })
    // The sidecar's `toAiSdkUserContent`: an image block becomes a data-URI file part.
    const blocks = built.content as SendContentBlock[]
    const snapshot1 = [
      { role: "system", content: "You are Cognia." },
      {
        role: "user",
        content: blocks.map((block) =>
          block.type === "image"
            ? {
                type: "file",
                mediaType: block.source.media_type,
                data: `data:${block.source.media_type};base64,${block.source.data}`,
              }
            : block
        ),
      },
      {
        role: "assistant",
        content: [text("Let me look."), call("call_1", "Read", { file_path: "src/a.ts" })],
      },
      {
        role: "tool",
        content: [result("call_1", "Read", { type: "text", value: "const a = 1\nexport { a }" })],
      },
      { role: "assistant", content: [call("call_2", "TodoWrite", { todos })] },
      {
        role: "tool",
        content: [result("call_2", "TodoWrite", { type: "text", value: "Todos updated" })],
      },
      { role: "assistant", content: [call("call_3", "mcp__browser__screenshot", {})] },
      {
        role: "tool",
        content: [
          result("call_3", "mcp__browser__screenshot", {
            type: "text",
            value: `captured\n${placeholder}`,
          }),
        ],
      },
      {
        role: "user",
        content: [
          text("Image(s) returned by the tool call(s) above:"),
          { type: "file", mediaType: "image/png", data: { type: "data", data: PNG } },
        ],
      },
      { role: "assistant", content: [call("call_4", "Bash", { command: "pnpm lint" })] },
      {
        role: "tool",
        content: [result("call_4", "Bash", { type: "error-text", value: "exit code 1" })],
      },
      { role: "assistant", content: [text("Fixed the import.")] },
    ]
    await save({
      role: "assistant",
      content: "Fixed the import.",
      meta: {
        model: "gpt-4o",
        provider: "openai",
        runtimeHistory: { version: 1, runtime: "ai-sdk", provider: "openai", messages: snapshot1 },
      },
    })

    // Turn 2: stopped by the user after one tool, before any text.
    const prompt2 = "now run the tests"
    await history.prepare()
    await save({ role: "user", content: prompt2 })
    dispatch({ type: "TURN_START", prompt: prompt2, turn: 1 })
    stream(
      { type: "tool-call", id: "call_5", toolName: "Bash", input: { command: "pnpm test" } },
      { type: "tool-result", id: "call_5", toolName: "Bash", result: "PASS 12 tests" }
    )
    dispatch({ type: "TURN_ABORTED" })
    await save({
      role: "assistant",
      content: "",
      meta: {
        model: "gpt-4o",
        provider: "openai",
        interrupted: true,
        runtimeHistory: {
          version: 1,
          runtime: "ai-sdk",
          provider: "openai",
          messages: [
            ...snapshot1,
            { role: "user", content: prompt2 },
            { role: "assistant", content: [call("call_5", "Bash", { command: "pnpm test" })] },
            {
              role: "tool",
              content: [result("call_5", "Bash", { type: "text", value: "PASS 12 tests" })],
            },
          ],
        },
      },
    })

    // The writer stored the second reply as a delta on the first.
    const stored = fs
      .readFileSync(sessionTranscriptPath(home, sessionId), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as TranscriptEntry)
    expect(stored[3]!.meta!.runtimeHistory).toMatchObject({ version: 2 })
    expect(stored[3]!.meta!.runtimeHistory).not.toHaveProperty("messages")

    const resumed = transcriptToCells(iterStoredTranscript(home, sessionId), options)
    const shown = (cells: Cell[]) => cells.map(({ id: _id, ...cell }) => cell)
    // The live notice counted the attachment; the replay names it.
    expect(live.cells[1]).toMatchObject({ kind: "notice", message: "📎 1 image" })
    expect(resumed[1]).toMatchObject({ kind: "notice", message: "📎 shot.png (image)" })
    const [liveNotice, ...liveRest] = shown(live.cells).splice(1)
    const [resumedNotice, ...resumedRest] = shown(resumed).splice(1)
    expect(resumedNotice!.kind).toBe(liveNotice!.kind)
    expect(shown(resumed)[0]).toEqual(shown(live.cells)[0])
    expect(resumedRest).toEqual(liveRest)
    expect(kinds(resumed)).toEqual([
      `user:${prompt1}`,
      "notice:📎 shot.png (image)",
      "assistant:Let me look.",
      "tool:Read:done",
      "todo",
      "tool:mcp__browser__screenshot:done",
      "tool:Bash:error",
      "assistant:Fixed the import.",
      `user:${prompt2}`,
      "tool:Bash:done",
      "notice:Turn stopped by user.",
    ])
  })
})

it("replays a turn unchanged when its rows arrive in different batches", () => {
  const rows: TranscriptEntry[] = [
    { role: "user", content: "first", ts: 1 },
    { role: "assistant", content: "second", ts: 2 },
    { role: "user", content: "third", ts: 3 },
  ]
  const times: number[] = []
  const scan = replayTranscriptBatches([[rows[0]], [], rows.slice(1)], options, times)
  let step = scan.next()
  while (!step.done) step = scan.next()
  expect(step.value).toEqual(transcriptToCells(rows, options))
  expect(times).toEqual([1, 2, 3])
})
