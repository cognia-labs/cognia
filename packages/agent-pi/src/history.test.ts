import {
  detectPiSession,
  isSupportedPiHeader,
  parsePiSessionFile,
  PI_HISTORY_FORMAT,
  readPiSession,
  summarizePiSession,
} from "./history"

const jsonl = (...rows: unknown[]) => rows.map((row) => JSON.stringify(row)).join("\n")
const header = (extra: Record<string, unknown> = {}) => ({
  type: "session",
  version: 3,
  id: "pi-1",
  timestamp: "2026-08-01T00:00:00.000Z",
  cwd: "/repo",
  ...extra,
})
const at = (second: number) => `2026-08-01T00:00:${String(second).padStart(2, "0")}.000Z`

describe("parsePiSessionFile", () => {
  it("keeps the header apart and counts unparseable or non-object lines", () => {
    const parsed = parsePiSessionFile(
      [
        JSON.stringify(header()),
        "{truncated",
        "[1,2]",
        "null",
        JSON.stringify({ type: "label" }),
        "",
      ].join("\n")
    )
    expect(parsed.header?.id).toBe("pi-1")
    expect(parsed.entries).toEqual([{ type: "label" }])
    expect(parsed.corruptLines).toBe(3)
  })

  it("accepts the three format versions and a header that predates the field", () => {
    expect(isSupportedPiHeader(null)).toBe(false)
    expect(isSupportedPiHeader({ type: "session" })).toBe(true)
    for (const version of [1, 2, 3])
      expect(isSupportedPiHeader({ type: "session", version })).toBe(true)
    expect(isSupportedPiHeader({ type: "session", version: 4 })).toBe(false)
  })
})

describe("readPiSession", () => {
  it("folds tool results onto their call and keeps model, usage and title", () => {
    const read = readPiSession(
      jsonl(
        header(),
        {
          type: "message",
          id: "a",
          parentId: null,
          timestamp: at(1),
          message: { role: "user", content: "Fix it" },
        },
        {
          type: "message",
          id: "b",
          parentId: "a",
          timestamp: at(2),
          message: {
            role: "assistant",
            provider: "deepseek",
            model: "chat",
            usage: {
              input: 10,
              output: 4,
              reasoning: 1,
              cacheRead: 2,
              cacheWrite: 3,
              costUsd: 0.5,
            },
            content: [
              { type: "thinking", thinking: "plan" },
              { type: "toolCall", id: "t1", name: "read", arguments: { path: "a.ts" } },
              { type: "toolCall", id: "t2", name: "bash", arguments: { command: "false" } },
              { type: "image", data: "AA", mimeType: "image/jpeg" },
            ],
          },
        },
        {
          type: "message",
          id: "c",
          parentId: "b",
          timestamp: at(3),
          message: {
            role: "toolResult",
            toolCallId: "t1",
            toolName: "read",
            content: [{ type: "text", text: "body" }],
          },
        },
        {
          type: "message",
          id: "d",
          parentId: "c",
          timestamp: at(4),
          message: {
            role: "toolResult",
            toolCallId: "t2",
            toolName: "bash",
            isError: true,
            content: "exit 1",
          },
        }
      ),
      "/sessions/file.jsonl"
    )
    const { session } = read
    expect(session.sourceId).toBe(PI_HISTORY_FORMAT.sourceId)
    expect(session.originalSessionId).toBe("pi-1")
    expect(session.title).toBe("Fix it")
    expect(session.model).toBe("deepseek/chat")
    expect(session.cwd).toBe("/repo")
    expect(session.updatedAt).toBe(Date.parse(at(2)))
    expect(session.messages).toHaveLength(2)
    expect(session.messages[1]).toEqual({
      role: "assistant",
      createdAt: Date.parse(at(2)),
      usage: {
        inputTokens: 10,
        // `reasoning` (1) is already included inside Pi's `output` (4); never double-count.
        outputTokens: 4,
        cacheReadInputTokens: 2,
        cacheCreationInputTokens: 3,
        totalCostUsd: 0.5,
      },
      usageModel: "chat",
      parts: [
        { type: "reasoning", text: "plan" },
        {
          type: "tool",
          name: "read",
          toolCallId: "t1",
          input: { path: "a.ts" },
          result: { ok: true, output: "body" },
        },
        {
          type: "tool",
          name: "bash",
          toolCallId: "t2",
          input: { command: "false" },
          result: { ok: false, errorText: "exit 1" },
        },
        { type: "file", mediaType: "image/jpeg", url: "data:image/jpeg;base64,AA" },
      ],
    })
    expect(session.losses).toEqual([])
    expect(session.messages[0]!.annotations).toBeUndefined()
    expect(read.branches).toEqual([])
    expect(read.sessionVersion).toBe(3)
  })

  it("keeps orphan results, bash runs, injected context and summaries, and reports what it cannot carry", () => {
    // A linear chain: every entry links to the one before it.
    const rows: Record<string, unknown>[] = [
      {
        type: "message",
        id: "e1",
        timestamp: at(1),
        message: { role: "toolResult", toolCallId: "x", content: "lost" },
      },
      {
        type: "message",
        id: "b1",
        timestamp: at(2),
        message: { role: "bashExecution", command: "ls", output: "a" },
      },
      { type: "message", timestamp: at(3), message: { role: "bashExecution" } },
      { type: "custom_message", timestamp: at(4), content: "context" },
      { type: "compaction", timestamp: at(5), summary: "earlier" },
      { type: "branch_summary", timestamp: at(6) },
      { type: "model_change", provider: "p", modelId: "m2", timestamp: at(7) },
      {
        type: "message",
        timestamp: at(8),
        message: { role: "assistant", model: "m3", content: "ok" },
      },
      { type: "custom", customType: "todo", timestamp: at(9) },
      { type: "custom", customType: "todo", timestamp: at(10) },
      { type: "mystery", timestamp: at(11) },
      { type: "label", timestamp: at(12) },
    ]
    let previous: string | null = null
    const chained = rows.map((row, index) => {
      const id = (row.id as string | undefined) ?? `n${index}`
      const linked = { ...row, id, parentId: previous }
      previous = id
      return linked
    })
    // The bash run without an id of its own falls back to a positional call id.
    delete (chained[2] as { id?: string }).id
    chained[3]!.parentId = null
    const read = readPiSession(
      [
        JSON.stringify(header({ version: undefined, id: undefined })),
        ...chained.slice(0, 3).map((row) => JSON.stringify(row)),
        "{cut",
      ].join("\n"),
      "/sessions/fallback.jsonl"
    )
    expect(read.session.originalSessionId).toBe("/sessions/fallback.jsonl")
    expect(read.sessionVersion).toBe(1)

    const full = readPiSession(
      [
        JSON.stringify(header()),
        ...chained.slice(3).map((row) => JSON.stringify(row)),
        "{cut",
      ].join("\n"),
      "loc"
    )
    expect(full.session.title).toBe("Pi session")
    expect(full.session.model).toBe("m3")
    expect(full.session.messages.map((message) => message.parts)).toEqual([
      [{ type: "text", text: "context" }],
      [{ type: "text", text: "earlier" }],
      [{ type: "text", text: "ok" }],
    ])
    // A model with no counts keeps the model; the notes ride the first message.
    expect(full.session.messages[2]!.annotations).toEqual({ model: "m3" })
    expect(full.session.messages[0]!.annotations).toEqual({
      contextCleared: true,
      piImport: {
        sessionVersion: 3,
        notes: { "custom:todo": 2, "unknown:mystery": 1, corrupt_lines: 1 },
      },
    })
    expect(full.session.losses.map((loss) => [loss.path, loss.kind])).toEqual([
      ["entries.custom.todo", "dropped"],
      ["entries.mystery", "dropped"],
      ["lines", "dropped"],
    ])
  })

  it("keeps an orphan tool result as text and numbers an id-less bash run by position", () => {
    const read = readPiSession(
      jsonl(
        header(),
        {
          type: "message",
          id: "a",
          parentId: null,
          timestamp: at(1),
          message: { role: "toolResult", toolCallId: "x", content: "lost" },
        },
        {
          type: "message",
          id: "b",
          parentId: "a",
          timestamp: at(2),
          message: { role: "bashExecution", command: "ls", output: "out" },
        },
        {
          type: "message",
          id: "c",
          parentId: "b",
          timestamp: at(3),
          message: { role: "bashExecution" },
        }
      ),
      "loc"
    )
    expect(read.session.messages.map((message) => message.parts)).toEqual([
      [{ type: "text", text: "lost" }],
      [
        {
          type: "tool",
          name: "bash",
          toolCallId: "b",
          input: { command: "ls" },
          result: { ok: true, output: "out" },
        },
      ],
      [{ type: "tool", name: "bash", toolCallId: "c", input: { command: "" } }],
    ])
    expect(read.session.losses.map((loss) => [loss.path, loss.kind])).toEqual([
      ["entries.toolResult", "approximated"],
    ])
    // A linear legacy file with no ids at all is read in file order.
    const legacy = readPiSession(
      jsonl(
        { type: "session", cwd: "/r" },
        { type: "message", timestamp: at(1), message: { role: "user", content: "q" } },
        { type: "message", timestamp: at(2), message: { role: "bashExecution", command: "pwd" } }
      ),
      "legacy.jsonl"
    )
    expect(legacy.session.messages[1]!.parts).toEqual([
      { type: "tool", name: "bash", toolCallId: "bash-2", input: { command: "pwd" } },
    ])
  })

  it("records a fork origin even for a clean file", () => {
    const read = readPiSession(
      jsonl(
        header({
          parentSession: "C:\\Users\\me\\.pi\\agent\\sessions\\--repo--\\2026_parent.jsonl",
        }),
        { type: "message", id: "a", timestamp: at(1), message: { role: "user", content: "hi" } }
      ),
      "loc"
    )
    expect(read.forkedFrom).toContain("2026_parent.jsonl")
    expect(read.session.relationKind).toBe("fork")
    expect(read.session.parentNativeSessionId).toBe("2026_parent")
    expect(read.session.messages[0]!.annotations).toEqual({
      piImport: { sessionVersion: 3, forkedFrom: read.forkedFrom },
    })
  })

  it("reads every alternate leaf as a branch, newest first, and skips empty ones", () => {
    const read = readPiSession(
      jsonl(
        header(),
        {
          type: "message",
          id: "root",
          parentId: null,
          timestamp: at(1),
          message: { role: "user", content: "start" },
        },
        {
          type: "message",
          id: "old",
          parentId: "root",
          timestamp: at(2),
          message: { role: "assistant", content: "old" },
        },
        { type: "label", id: "quiet", parentId: "root", timestamp: at(3) },
        {
          type: "message",
          id: "mid",
          parentId: "root",
          timestamp: at(4),
          message: { role: "user", content: "retry" },
        },
        { type: "custom", id: "ext", parentId: "mid", timestamp: at(5), customType: "x" },
        {
          type: "message",
          id: "new",
          parentId: "root",
          timestamp: at(6),
          message: { role: "assistant", content: "new" },
        }
      ),
      "loc"
    )
    expect(read.session.messages.map((message) => message.parts[0])).toEqual([
      { type: "text", text: "start" },
      { type: "text", text: "new" },
    ])
    expect(read.branches.map((branch) => branch.leafId)).toEqual(["ext", "quiet", "old"])
    const [ext, quiet, old] = read.branches
    expect(ext!.session).toMatchObject({
      title: "start",
      relationKind: "branch",
      parentNativeSessionId: "pi-1",
      updatedAt: Date.parse(at(4)),
    })
    expect(ext!.session.losses.map((loss) => loss.path)).toEqual(["entries.custom.x"])
    expect(quiet!.session.messages).toHaveLength(1)
    expect(old!.session.messages.map((message) => message.role)).toEqual(["user", "assistant"])
  })
})

describe("summarizePiSession", () => {
  it("counts message entries, titles from the first user text and keeps the newest timestamp", () => {
    const summary = summarizePiSession(
      jsonl(
        header(),
        {
          type: "message",
          timestamp: at(3),
          message: { role: "user", content: [{ type: "text", text: "Hello" }] },
        },
        { type: "message", timestamp: at(9), message: { role: "assistant", content: "Hi" } },
        { type: "label", timestamp: at(12) }
      ),
      "/s/a.jsonl"
    )
    expect(summary).toEqual({
      sourceId: "pi",
      originalSessionId: "pi-1",
      title: "Hello",
      messageCount: 2,
      updatedAt: Date.parse(at(12)),
      cwd: "/repo",
    })
  })

  it("skips unsupported, headerless and empty files", () => {
    expect(summarizePiSession(jsonl(header({ version: 9 })), "x")).toBeNull()
    expect(
      summarizePiSession(jsonl({ type: "message", message: { role: "user", content: "hi" } }), "x")
    ).toBeNull()
    expect(summarizePiSession(jsonl(header()), "x")).toBeNull()
  })
})

describe("detectPiSession", () => {
  const file = (path: string, content: string) => ({ path, name: path, content })
  it("matches Pi paths or a session header with a cwd", () => {
    expect(detectPiSession([file("/home/u/.pi/agent/sessions/a.jsonl", "")])).toBe("match")
    expect(detectPiSession([file("C:\\Users\\u\\.pi\\agent\\s.jsonl", "")])).toBe("match")
    expect(detectPiSession([file("/tmp/a.jsonl", `\n${JSON.stringify(header())}`)])).toBe("match")
    expect(detectPiSession([file("/tmp/a.jsonl", JSON.stringify({ type: "session" }))])).toBe("no")
    expect(detectPiSession([file("/tmp/a.jsonl", "not json")])).toBe("no")
    expect(detectPiSession([file("/tmp/a.jsonl", "")])).toBe("no")
  })

  it("rejects Oh My Pi XDG paths and transcripts with OMP-only records", () => {
    const ompModeTranscript = jsonl(
      header(),
      { type: "message", id: "m1", parentId: null, message: { role: "user", content: "Hello" } },
      { type: "mode_change", id: "mc1", parentId: "m1", mode: "plan" }
    )
    expect(detectPiSession([file("/picked/test.jsonl", ompModeTranscript)])).toBe("no")
    expect(summarizePiSession(ompModeTranscript, "/picked/test.jsonl")).toBeNull()
    expect(
      detectPiSession([
        file("/sample-data/omp/profiles/team/sessions/s.jsonl", JSON.stringify(header())),
      ])
    ).toBe("no")
  })
})

describe("Pi 1.8+ session entries, system messages and failed bashExecution", () => {
  it("skips role:system entries, folds type:usage spend, preserves compaction usage, handles context_edit and marks failed bashExecution as ok:false", () => {
    const transcript = jsonl(
      header(),
      {
        type: "message",
        id: "sys",
        parentId: null,
        timestamp: at(1),
        message: { role: "system", content: "You are a coding assistant." },
      },
      {
        type: "message",
        id: "u1",
        parentId: "sys",
        timestamp: at(2),
        message: { role: "user", content: "Run tests" },
      },
      {
        type: "message",
        id: "a1",
        parentId: "u1",
        timestamp: at(3),
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-sonnet-4-5",
          content: [{ type: "text", text: "Running." }],
          usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } },
        },
      },
      {
        type: "usage",
        id: "u-warm",
        parentId: "a1",
        timestamp: at(4),
        kind: "cache_warm",
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        usage: { input: 0, output: 0, cacheRead: 500, cacheWrite: 0, cost: { total: 0.005 } },
      },
      {
        type: "context_edit",
        id: "ce1",
        parentId: "u-warm",
        timestamp: at(5),
        targetId: "a1",
        replacement: null,
      },
      {
        type: "message",
        id: "b1",
        parentId: "ce1",
        timestamp: at(6),
        message: {
          role: "bashExecution",
          command: "npm test",
          output: "FAIL",
          exitCode: 1,
          cancelled: false,
        },
      },
      {
        type: "compaction",
        id: "c1",
        parentId: "b1",
        timestamp: at(7),
        summary: "Compacted summary",
        firstKeptEntryId: "b1",
        usage: { input: 50, output: 10, cost: { total: 0.002 } },
      }
    )

    const read = readPiSession(transcript, "pi-1")
    // System message must NOT become an assistant message.
    expect(read.session.messages.map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "assistant",
      "assistant",
    ])
    // Usage entry folded onto assistant message.
    expect(read.session.messages[1]!.usage).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      cacheReadInputTokens: 500,
      cacheCreationInputTokens: 0,
      totalCostUsd: 0.015,
    })
    // Failed bashExecution marked ok: false.
    expect(read.session.messages[2]!.parts[0]).toMatchObject({
      type: "tool",
      name: "bash",
      result: { ok: false, errorText: "FAIL" },
    })
    // Compaction keeps its own usage.
    expect(read.session.messages[3]!.usage).toMatchObject({
      inputTokens: 50,
      outputTokens: 10,
      totalCostUsd: 0.002,
    })
    // context_edit reported cleanly, not unknown:context_edit.
    expect(read.session.losses.map((l) => l.path)).toEqual(["entries.context_edit"])

    // System-only sessions must summarize to null (empty).
    expect(
      summarizePiSession(
        jsonl(header(), {
          type: "message",
          id: "sys-only",
          parentId: null,
          timestamp: at(1),
          message: { role: "system", content: "" },
        }),
        "/s/empty.jsonl"
      )
    ).toBeNull()
  })

  it("accepts native Pi custom/hookMessage roles, honors compaction firstKeptEntryId, excludeFromContext, context_edit, toolResult.usage, hidden custom_message, and session_info title/clear", () => {
    const transcript = jsonl(
      header(),
      {
        type: "message",
        id: "u1",
        parentId: null,
        timestamp: at(1),
        message: { role: "user", content: "Old pre-compaction prompt" },
      },
      {
        type: "message",
        id: "h1",
        parentId: "u1",
        timestamp: at(2),
        message: { role: "hookMessage", content: "v2 hook context" },
      },
      {
        type: "message",
        id: "a1",
        parentId: "h1",
        timestamp: at(3),
        message: {
          role: "assistant",
          provider: "openai",
          model: "gpt-6",
          usage: { input: 10, output: 5 },
          content: [{ type: "toolCall", id: "tc1", name: "codemode", arguments: {} }],
        },
      },
      {
        type: "message",
        id: "tr1",
        parentId: "a1",
        timestamp: at(4),
        message: {
          role: "toolResult",
          toolCallId: "tc1",
          toolName: "codemode",
          content: [{ type: "text", text: "nested ok" }],
          usage: { input: 3, output: 2, cost: { total: 0.004 } },
        },
      },
      {
        type: "compaction",
        id: "cmp1",
        parentId: "tr1",
        timestamp: at(5),
        summary: "Summary up to a1",
        firstKeptEntryId: "a1",
      },
      {
        type: "message",
        id: "b1",
        parentId: "cmp1",
        timestamp: at(6),
        message: {
          role: "bashExecution",
          command: "cat secret.env",
          output: "LOCAL_ONLY",
          exitCode: 0,
          excludeFromContext: true,
        },
      },
      {
        type: "message",
        id: "u2",
        parentId: "b1",
        timestamp: at(7),
        message: { role: "user", content: "Original user text" },
      },
      {
        type: "context_edit",
        id: "ce-replace",
        parentId: "u2",
        timestamp: at(8),
        targetId: "u2",
        replacement: "Edited user text for model",
      },
      {
        type: "custom_message",
        id: "cm-hidden",
        parentId: "ce-replace",
        timestamp: at(9),
        customType: "ext",
        content: "Hidden extension payload",
        display: false,
      },
      {
        type: "session_info",
        id: "si1",
        parentId: "cm-hidden",
        timestamp: at(10),
        name: "My Pi Refactor",
      }
    )

    // Legitimate Pi files carrying `hookMessage` / `custom` must NOT be misclassified as OMP.
    expect(detectPiSession([{ path: "/tmp/s.jsonl", name: "s.jsonl", content: transcript }])).toBe(
      "match"
    )
    const summary = summarizePiSession(transcript, "/tmp/s.jsonl")
    expect(summary?.title).toBe("My Pi Refactor")

    const read = readPiSession(transcript, "pi-1")
    expect(read.session.title).toBe("My Pi Refactor")
    // u1 and h1 precede compaction.firstKeptEntryId ("a1") → marked contextCleared.
    expect(read.session.messages[0]!.annotations?.contextCleared).toBe(true)
    expect(read.session.messages[1]!.annotations?.contextCleared).toBe(true)
    // a1 is kept and receives folded toolResult.usage (10+3=13 input, 5+2=7 output).
    expect(read.session.messages[2]!.annotations?.contextCleared).toBeUndefined()
    expect(read.session.messages[2]!.usage).toEqual({
      inputTokens: 13,
      outputTokens: 7,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
      totalCostUsd: 0.004,
    })
    // bashExecution with excludeFromContext=true is marked contextCleared.
    expect(read.session.messages[4]!.annotations?.contextCleared).toBe(true)
    // u2 retains raw text in parts and carries piContextEditReplacement for continuation seeds.
    expect(read.session.messages[5]!.parts).toEqual([{ type: "text", text: "Original user text" }])
    expect(read.session.messages[5]!.annotations?.piContextEditReplacement).toBe(
      "Edited user text for model"
    )
    // Hidden custom_message (display=false) is omitted from visible turns with a loss note.
    expect(read.session.messages.some((m) => JSON.stringify(m).includes("Hidden extension"))).toBe(
      false
    )
    expect(read.session.losses.map((l) => l.path)).toContain("entries.custom_message")

    // Clearing session_info with empty/blank name falls back to derived user title.
    const cleared = `${transcript}\n${JSON.stringify({
      type: "session_info",
      id: "si2",
      parentId: "si1",
      timestamp: at(11),
      name: "   ",
    })}`
    expect(summarizePiSession(cleared, "/tmp/s.jsonl")?.title).toBe("Old pre-compaction prompt")
    expect(readPiSession(cleared, "pi-1").session.title).toBe("Old pre-compaction prompt")
  })

  it("preserves Pi 1.5+ concrete responseModel and cost.totalFromProvider metadata", () => {
    const read = readPiSession(
      jsonl(
        header(),
        {
          type: "message",
          id: "u1",
          parentId: null,
          timestamp: at(1),
          message: { role: "user", content: "Route this" },
        },
        {
          type: "message",
          id: "a1",
          parentId: "u1",
          timestamp: at(2),
          message: {
            role: "assistant",
            provider: "radius",
            model: "radius/auto",
            responseModel: "deepseek-v4.1-flash",
            content: [{ type: "text", text: "Routed." }],
            usage: {
              input: 20,
              output: 8,
              cost: { total: 0.001, totalFromProvider: true },
            },
          },
        }
      ),
      "pi-virtual"
    )
    expect(read.session.messages[1]!.usageModel).toBe("deepseek-v4.1-flash")
    expect(read.session.messages[1]!.annotations).toEqual({
      requestedModel: "radius/auto",
      costFromProvider: true,
    })
  })

  it("never lets context_edit resurrect compacted or excludeFromContext messages, supports toolResult edits, and fails closed on unresolved compaction firstKeptEntryId", () => {
    const transcript = jsonl(
      header(),
      {
        type: "message",
        id: "pre-u",
        parentId: null,
        timestamp: at(1),
        message: { role: "user", content: "Pre-compaction secret" },
      },
      {
        type: "compaction",
        id: "cmp",
        parentId: "pre-u",
        timestamp: at(2),
        summary: "Compacted summary",
        firstKeptEntryId: "missing-entry-id",
      },
      {
        type: "context_edit",
        id: "ce-resurrect",
        parentId: "cmp",
        timestamp: at(3),
        targetId: "pre-u",
        replacement: "Attempted resurrection",
      },
      {
        type: "message",
        id: "b-excl",
        parentId: "ce-resurrect",
        timestamp: at(4),
        message: {
          role: "bashExecution",
          command: "secret",
          output: "HIDDEN",
          exitCode: 0,
          excludeFromContext: true,
        },
      },
      {
        type: "context_edit",
        id: "ce-excl",
        parentId: "b-excl",
        timestamp: at(5),
        targetId: "b-excl",
        replacement: "Should not resurrect !!",
      },
      {
        type: "message",
        id: "a-tool",
        parentId: "ce-excl",
        timestamp: at(6),
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "x" } }],
        },
      },
      {
        type: "message",
        id: "tr-1",
        parentId: "a-tool",
        timestamp: at(7),
        message: {
          role: "toolResult",
          toolCallId: "call-1",
          toolName: "read",
          content: [{ type: "text", text: "RAW_SENSITIVE_OUTPUT" }],
        },
      },
      {
        type: "context_edit",
        id: "ce-tool",
        parentId: "tr-1",
        timestamp: at(8),
        targetId: "tr-1",
        replacement: "REDACTED_TOOL_OUTPUT",
      }
    )
    const read = readPiSession(transcript, "pi-edge")
    // Unresolved firstKeptEntryId fails closed: pre-u stays contextCleared even after non-null context_edit.
    expect(read.session.messages[0]!.annotations?.contextCleared).toBe(true)
    // excludeFromContext stays contextCleared even after non-null context_edit.
    expect(read.session.messages[2]!.annotations?.contextCleared).toBe(true)
    // Matched toolResult edit is recorded on the owning assistant message.
    expect(read.session.messages[3]!.annotations?.piToolResultContextEdits).toEqual({
      "call-1": "REDACTED_TOOL_OUTPUT",
    })
  })
})
