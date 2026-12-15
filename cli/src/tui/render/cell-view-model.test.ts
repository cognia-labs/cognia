/** @jest-environment node */
import { RENDER_DEFAULTS } from "../../config/schema"
import { BUILTIN_THEMES } from "../theme/builtins"
import type { ToolCell } from "../state/types"
import {
  describeContentPart,
  isUserCancellationResult,
  prepareToolResultBody,
  resolveHeadingStyle,
  resolveToolCardModel,
  SUBAGENT_STATUS_LABEL,
} from "./cell-view-model"

const baseTool = (over: Partial<ToolCell> = {}): ToolCell => ({
  id: "t1",
  kind: "tool",
  callKey: "k1",
  toolName: "bash",
  input: {},
  status: "done",
  collapsed: true,
  ...over,
})

describe("SUBAGENT_STATUS_LABEL & isUserCancellationResult", () => {
  it("maps every tool status to its subagent label", () => {
    expect(SUBAGENT_STATUS_LABEL).toEqual({
      running: "running",
      done: "done",
      error: "failed",
      cancelled: "stopped",
    })
  })

  it("identifies generic user cancellation text regardless of spelling or trailing period", () => {
    expect(
      isUserCancellationResult(baseTool({ status: "cancelled", result: "Cancelled by user." }))
    ).toBe(true)
    expect(
      isUserCancellationResult(baseTool({ status: "cancelled", result: "canceled by user" }))
    ).toBe(true)
    expect(
      isUserCancellationResult(baseTool({ status: "cancelled", result: "partial output" }))
    ).toBe(false)
    expect(
      isUserCancellationResult(baseTool({ status: "done", result: "Cancelled by user." }))
    ).toBe(false)
    expect(isUserCancellationResult(baseTool({ status: "cancelled", result: { ok: false } }))).toBe(
      false
    )
  })
})

describe("resolveHeadingStyle", () => {
  const palette = BUILTIN_THEMES.cognia

  it("differentiates all 6 heading levels with theme colors and terminal styles", () => {
    expect(resolveHeadingStyle(1, palette)).toEqual({
      color: palette.heading1,
      bold: true,
      italic: false,
      underline: true,
      dimColor: false,
      terminalStyle: "accent",
    })
    expect(resolveHeadingStyle(2, palette)).toEqual({
      color: palette.heading2,
      bold: true,
      italic: false,
      underline: false,
      dimColor: false,
      terminalStyle: "warning",
    })
    expect(resolveHeadingStyle(3, palette)).toEqual({
      color: palette.heading3,
      bold: true,
      italic: false,
      underline: false,
      dimColor: false,
      terminalStyle: "success",
    })
    expect(resolveHeadingStyle(4, palette)).toEqual({
      color: palette.heading3,
      bold: true,
      italic: true,
      underline: false,
      dimColor: false,
      terminalStyle: "success",
    })
    expect(resolveHeadingStyle(5, palette)).toEqual({
      color: palette.muted,
      bold: false,
      italic: true,
      underline: false,
      dimColor: true,
      terminalStyle: "muted",
    })
    expect(resolveHeadingStyle(6, palette)).toEqual({
      color: palette.muted,
      bold: false,
      italic: true,
      underline: false,
      dimColor: true,
      terminalStyle: "muted",
    })
  })

  it("handles an omitted palette gracefully", () => {
    expect(resolveHeadingStyle(1)).toMatchObject({
      color: undefined,
      bold: true,
      underline: true,
      terminalStyle: "accent",
    })
    expect(resolveHeadingStyle(6)).toMatchObject({
      color: undefined,
      italic: true,
      dimColor: true,
      terminalStyle: "muted",
    })
  })
})

describe("resolveToolCardModel", () => {
  it("resolves diff, diffLang, tail preview, chip, and non-collapsible flag for edit tools", () => {
    const content = Array.from({ length: 60 }, (_, i) => `const v${i} = ${i}`).join("\n")
    const model = resolveToolCardModel(
      baseTool({
        toolName: "write",
        input: { file_path: "/src/app.ts", content },
        result: "written",
      }),
      false
    )
    expect(model.subagent).toBeNull()
    expect(model.summary).toContain("/src/app.ts")
    expect(model.diff.length).toBeGreaterThan(50)
    expect(model.diffLang).toBe("typescript")
    expect(model.diffPreview.hidden).toBe(10)
    expect(model.chip).toMatchObject({ kind: "diff", added: 60, removed: 0 })
    expect(model.collapsible).toBe(false)
    expect(model.missingDetails).toBe("")
  })

  it("suppresses collapsed detail preview for auto-approvable shell and context tools", () => {
    const readOnlyShell = resolveToolCardModel(
      baseTool({
        toolName: "bash",
        input: { command: "git status" },
        result: "clean tree",
      }),
      false
    )
    expect(readOnlyShell.detail).toBeNull()
    expect(readOnlyShell.collapsible).toBe(true)

    const contextRead = resolveToolCardModel(
      baseTool({
        toolName: "read",
        input: { file_path: "/a.ts" },
        result: "first\nsecond",
      }),
      false
    )
    expect(contextRead.detail).toBeNull()
    expect(contextRead.chip).toMatchObject({ kind: "lines", count: 2 })

    const mutatingShell = resolveToolCardModel(
      baseTool({
        toolName: "bash",
        input: { command: "mv a b" },
        result: "moved\n",
      }),
      false
    )
    expect(mutatingShell.detail).toEqual({ text: "moved", tone: "neutral" })
  })

  it("moves error descriptors onto the detail line instead of the header chip", () => {
    const failed = resolveToolCardModel(
      baseTool({
        status: "error",
        isError: true,
        input: { command: "false" },
        result: "Error: boom\nstack",
      }),
      false
    )
    expect(failed.chip).toBeNull()
    expect(failed.detail).toEqual({ text: "Error: boom", tone: "error" })
  })

  it("flags settled non-subagent tools with neither summary nor result details", () => {
    const done = resolveToolCardModel(baseTool({ toolName: "read", input: {} }), false)
    expect(done.missingDetails).toBe("completed · no details")

    const failed = resolveToolCardModel(
      baseTool({ toolName: "git_log", input: {}, status: "error", isError: true }),
      false
    )
    expect(failed.missingDetails).toBe("failed · no error details")
  })

  it("treats cancelled user-abort text as non-useful output", () => {
    const cancelled = resolveToolCardModel(
      baseTool({ status: "cancelled", result: "Cancelled by user." }),
      false
    )
    expect(cancelled.hasUsefulResult).toBe(false)
    expect(cancelled.collapsible).toBe(false)
    expect(cancelled.detail).toBeNull()
  })

  it("resolves single and parallel-batch subagent metadata without missingDetails", () => {
    const single = resolveToolCardModel(
      baseTool({
        toolName: "task",
        input: { subagent_type: "reviewer", prompt: "audit PR" },
        status: "done",
        result: "looks good",
      }),
      false
    )
    expect(single.subagent).toEqual({
      name: "reviewer",
      task: "audit PR",
      dispatchCount: 1,
      kindLabel: "subagent",
      statusLabel: "done",
    })
    expect(single.detail).toEqual({ text: "looks good", tone: "neutral" })
    expect(single.collapsible).toBe(true)
    expect(single.missingDetails).toBe("")

    const batch = resolveToolCardModel(
      baseTool({
        toolName: "dispatch_agent",
        input: {
          dispatches: [
            { subagentId: "ui", prompt: "check UI" },
            { subagentId: "api", prompt: "check API" },
          ],
        },
        status: "running",
      }),
      false
    )
    expect(batch.subagent).toMatchObject({
      name: "2 agents",
      dispatchCount: 2,
      kindLabel: "parallel batch · 2 agents",
      statusLabel: "running",
    })
    expect(batch.collapsible).toBe(false)
  })
})

describe("prepareToolResultBody focus", () => {
  const prefs = { ...RENDER_DEFAULTS, fileLineNumbers: false, syntaxHighlightInline: false }
  const lines = (count: number) => Array.from({ length: count }, (_, i) => `line ${i}`)

  it("slides the capped window so a match past the cap is shown", () => {
    const result = [...lines(70), "final NEEDLE"].join("\n")
    const plain = prepareToolResultBody({ result, prefs, maxWidth: 80 })!
    expect(plain.visibleLines).not.toContain("final NEEDLE")
    expect(plain.hiddenLines).toBe(31)
    const body = prepareToolResultBody({
      result,
      prefs,
      maxWidth: 80,
      focus: { line: 70, needle: "needle" },
    })!
    // The window ends at the last line, so it starts 40 lines before it.
    expect(body.skippedLines).toBe(31)
    expect(body.hiddenLines).toBe(0)
    expect(body.visibleLines).toHaveLength(40)
    expect(body.visibleLines[body.focusIndex!]).toBe("final NEEDLE")
    expect(body.lines.at(-1)).toBe("final NEEDLE")
  })

  it("keeps a third of the window above a match in the middle and numbers lines from it", () => {
    const body = prepareToolResultBody({
      result: lines(500).join("\n"),
      prefs: { ...prefs, fileLineNumbers: true },
      maxWidth: 80,
      focus: { line: 300 },
    })!
    // Over the pager threshold the window is 20 lines; 6 of them sit above.
    expect(body.tooBig).toBe(true)
    expect(body.skippedLines).toBe(294)
    expect(body.hiddenLines).toBe(500 - 294 - 20)
    expect(body.lines[body.focusIndex!]).toMatch(/^301 │ line 300$/)
  })

  it("leaves a match the head window already shows where it is", () => {
    const result = lines(70).join("\n")
    const body = prepareToolResultBody({ result, prefs, maxWidth: 80, focus: { line: 5 } })!
    const plain = prepareToolResultBody({ result, prefs, maxWidth: 80 })!
    expect(body.skippedLines).toBe(0)
    expect(body.lines).toEqual(plain.lines)
    expect(body.focusIndex).toBe(5)
  })

  it("never shortens the focused line, only the others", () => {
    const wide = `${"x".repeat(200)} TAIL`
    const body = prepareToolResultBody({
      result: `${wide}\n${"y".repeat(200)}`,
      prefs,
      maxWidth: 40,
      focus: { line: 0, needle: "tail" },
    })!
    expect(body.lines[0]).toBe(wide)
    expect(body.lines[1].length).toBeLessThan(200)
    expect(body.clipped).toBe(true)
  })

  it("shows the searched JSON text of a structured result, not its outline", () => {
    const result = { items: Array.from({ length: 60 }, (_, i) => ({ name: `entry-${i}` })) }
    const outline = prepareToolResultBody({ result, prefs, maxWidth: 80 })!
    expect(outline.visibleLines.join("\n")).not.toContain('"name"')
    const searched = JSON.stringify(result, null, 2).split("\n")
    const line = searched.findIndex((text) => text.includes("entry-55"))
    const body = prepareToolResultBody({
      result,
      prefs,
      maxWidth: 80,
      focus: { line, needle: "entry-55" },
    })!
    expect(body.visibleLines[body.focusIndex!]).toContain('"name": "entry-55"')
  })

  it("follows a match onto the rendered line a carriage return split off", () => {
    // A progress bar redraws with bare carriage returns: one searched line,
    // several rendered ones. CRLF line endings stay one line each.
    const result = [...lines(45).map((line) => `${line}\r`), "10%\r50%\rDONE marker", "after"].join(
      "\n"
    )
    const body = prepareToolResultBody({
      result,
      prefs,
      maxWidth: 80,
      focus: { line: 45, needle: "done marker" },
    })!
    expect(body.totalLines).toBe(45 + 3 + 1)
    expect(body.visibleLines[body.focusIndex!]).toBe("DONE marker")
  })
})

describe("prepareToolResultBody", () => {
  it("returns null for empty or newline-only results", () => {
    expect(prepareToolResultBody({ result: "", prefs: RENDER_DEFAULTS, maxWidth: 80 })).toBeNull()
    expect(prepareToolResultBody({ result: "\n", prefs: RENDER_DEFAULTS, maxWidth: 80 })).toBeNull()
    expect(prepareToolResultBody({ result: null, prefs: RENDER_DEFAULTS, maxWidth: 80 })).toBeNull()
  })

  it("normalizes a single trailing newline so line counts match renderResultLines", () => {
    const body = prepareToolResultBody({
      result: "a\nb\nc\n",
      prefs: { ...RENDER_DEFAULTS, fileLineNumbers: false, toolResultMaxLines: 3 },
      maxWidth: 80,
    })
    expect(body).not.toBeNull()
    expect(body!.totalLines).toBe(3)
    expect(body!.hiddenLines).toBe(0)
    expect(body!.lines).toEqual(["a", "b", "c"])
  })

  it("extracts startLine offset from offset, start_line, or startLine", () => {
    for (const input of [{ offset: 12 }, { start_line: 12 }, { startLine: 12 }]) {
      const body = prepareToolResultBody({
        result: "first\nsecond",
        toolName: "read",
        input,
        prefs: { ...RENDER_DEFAULTS, fileLineNumbers: true, syntaxHighlightInline: false },
        maxWidth: 80,
      })
      expect(body!.startLine).toBe(12)
      expect(body!.lines[0]).toContain("12 │ first")
      expect(body!.lines[1]).toContain("13 │ second")
    }
  })

  it("caps oversized results above pagerThresholdLines and marks tooBig", () => {
    const huge = Array.from({ length: 400 }, (_, i) => `row ${i}`).join("\n")
    const body = prepareToolResultBody({
      result: huge,
      prefs: RENDER_DEFAULTS,
      maxWidth: 80,
    })
    expect(body!.tooBig).toBe(true)
    expect(body!.maxLines).toBe(20)
    expect(body!.lines).toHaveLength(20)
    expect(body!.hiddenLines).toBe(380)
  })

  it("truncates wide lines in preview mode and preserves them in verbatim mode", () => {
    const wide = "x".repeat(120)
    const preview = prepareToolResultBody({
      result: wide,
      prefs: { ...RENDER_DEFAULTS, fileLineNumbers: false },
      maxWidth: 30,
      gutterWidth: 4,
      preview: true,
    })
    expect(preview!.clipped).toBe(true)
    expect(preview!.bodyWidth).toBe(26)
    expect(preview!.fittedLines[0].length).toBeLessThanOrEqual(26)

    const verbatim = prepareToolResultBody({
      result: wide,
      prefs: { ...RENDER_DEFAULTS, fileLineNumbers: false },
      maxWidth: 30,
      gutterWidth: 4,
      preview: false,
    })
    expect(verbatim!.clipped).toBe(false)
    expect(verbatim!.fittedLines[0]).toBe(wide)
  })

  it("falls back safely when reading a result throws", () => {
    const hostile = Object.defineProperty({}, "bad", {
      enumerable: true,
      get() {
        throw new Error("boom")
      },
    })
    const body = prepareToolResultBody({
      result: hostile,
      prefs: { ...RENDER_DEFAULTS, fileLineNumbers: false },
      maxWidth: 80,
    })
    expect(body!.lines).toEqual(["[unavailable tool result]"])
  })
})

describe("describeContentPart", () => {
  it("describes sources with safe-link filtering, score percentages, and snippets", () => {
    const desc = describeContentPart(
      {
        type: "sources",
        sources: [
          {
            id: "s1",
            title: "Docs",
            url: "https://example.test/docs",
            score: 0.914,
            snippet: "Details",
          },
          {
            id: "s2",
            url: "javascript:alert(1)",
          },
        ],
      },
      "part-src"
    )
    expect(desc).toEqual({
      type: "sources",
      header: "Sources (2)",
      target: "view:part-src",
      sources: [
        {
          id: "s1",
          index: 1,
          label: "Docs",
          url: "https://example.test/docs",
          safeUrl: "https://example.test/docs",
          scoreLabel: "91%",
          snippet: "Details",
        },
        {
          id: "s2",
          index: 2,
          label: "javascript:alert(1)",
          url: "javascript:alert(1)",
        },
      ],
    })
  })

  it("describes file, a2ui, artifact-ref, canvas-ref, and custom parts", () => {
    expect(
      describeContentPart(
        {
          type: "file",
          name: "report.pdf",
          uri: "file:///tmp/report.pdf",
          mediaType: "application/pdf",
          size: 2048,
          preview: "Summary",
        },
        "p-file"
      )
    ).toEqual({
      type: "file",
      header: "File · report.pdf · application/pdf · 2.0 KB",
      uri: "file:///tmp/report.pdf",
      preview: "Summary",
      commandHint: "/open p-file · /view p-file",
      target: "open:p-file",
    })

    expect(
      describeContentPart(
        { type: "a2ui", surfaceId: "surf-1", source: "mcp-bridge", payload: {} },
        "p-a2ui"
      )
    ).toEqual({
      type: "a2ui",
      header: "A2UI surface · surf-1",
      sourceLabel: "Source: mcp-bridge",
      commandHint: "/view p-a2ui",
      target: "view:p-a2ui",
    })

    expect(
      describeContentPart({ type: "artifact-ref", artifactId: "art-1", title: "Chart" }, "p-art")
    ).toEqual({
      type: "artifact-ref",
      header: "Artifact · Chart",
      commandHint: "/view p-art",
      target: "view:p-art",
    })

    expect(describeContentPart({ type: "canvas-ref", canvasId: "can-1" }, "p-can")).toEqual({
      type: "canvas-ref",
      header: "Canvas · can-1",
      commandHint: "/open p-can",
      target: "open:p-can",
    })

    expect(
      describeContentPart(
        { type: "custom", customType: "plugin.card", summary: "Card body" },
        "p-custom"
      )
    ).toEqual({
      type: "custom",
      header: "plugin.card",
      summary: "Card body",
      commandHint: "Structured fallback · /view p-custom",
      target: "view:p-custom",
    })
  })
})
