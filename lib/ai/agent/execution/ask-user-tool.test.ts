import {
  ASK_USER_TOOL_NAME,
  buildAskUserManifestEntry,
  parseAskUserArgs,
  formatAskUserAnswer,
  askUserAnswerFromInput,
  askUserInputQuestion,
  type AskUserRequest,
} from "./ask-user-tool"

describe("buildAskUserManifestEntry", () => {
  it("surfaces the ask_user tool with an object schema", () => {
    const entry = buildAskUserManifestEntry()
    expect(entry.name).toBe(ASK_USER_TOOL_NAME)
    expect(entry.pluginId).toBe("cognia-ask-user")
    expect((entry.jsonSchema as { type?: string }).type).toBe("object")
    expect(entry.description.length).toBeGreaterThan(0)
  })

  it("disables the round-trip timeout so a slow human answer is never severed", () => {
    expect(buildAskUserManifestEntry().timeoutMs).toBe(0)
  })
})

describe("parseAskUserArgs", () => {
  it("keeps a valid question + well-formed options", () => {
    const r = parseAskUserArgs({
      question: "Pick one",
      options: [
        { value: "a", label: "Apple" },
        { value: "b", label: "Banana" },
      ],
    })
    expect(r.question).toBe("Pick one")
    expect(r.options).toEqual([
      { value: "a", label: "Apple" },
      { value: "b", label: "Banana" },
    ])
    // Free text stays enabled by default even when options are present (explicit allowText: false opts out).
    expect(r.allowText).toBe(true)
    expect(
      parseAskUserArgs({
        question: "Pick one",
        options: [{ value: "a", label: "Apple" }],
        allowText: false,
      }).allowText
    ).toBe(false)
    expect(r.multiSelect).toBe(false)
  })

  it("falls back to the value when an option has no label", () => {
    const r = parseAskUserArgs({ question: "q", options: [{ value: "x" }] })
    expect(r.options).toEqual([{ value: "x", label: "x" }])
  })

  it("drops malformed options (no string value)", () => {
    const r = parseAskUserArgs({
      question: "q",
      options: [{ label: "no value" }, null, "nope", { value: 5 }],
    })
    expect(r.options).toEqual([])
  })

  it("defaults to free text when there are no options", () => {
    const r = parseAskUserArgs({ question: "q" })
    expect(r.allowText).toBe(true)
  })

  it("substitutes a placeholder for a missing / blank question", () => {
    expect(parseAskUserArgs({}).question).toBe("(no question provided)")
    expect(parseAskUserArgs({ question: "   " }).question).toBe("(no question provided)")
  })

  it("honours explicit multiSelect / allowText flags", () => {
    const r = parseAskUserArgs({
      question: "q",
      options: [{ value: "a", label: "A" }],
      multiSelect: true,
      allowText: true,
    })
    expect(r.multiSelect).toBe(true)
    expect(r.allowText).toBe(true)
  })
})

describe("formatAskUserAnswer", () => {
  const request: AskUserRequest = {
    question: "Pick",
    options: [
      { value: "a", label: "Apple" },
      { value: "b", label: "Banana" },
    ],
    multiSelect: true,
    allowText: true,
  }

  it("reports a cancellation distinctly", () => {
    expect(formatAskUserAnswer(request, { selected: [], text: "", cancelled: true })).toMatch(
      /dismissed/
    )
  })

  it("renders selected labels and free text together", () => {
    const out = formatAskUserAnswer(request, {
      selected: ["a", "b"],
      text: "also this",
      cancelled: false,
    })
    expect(out).toContain("Apple, Banana")
    expect(out).toContain("also this")
  })

  it("falls back to the raw value when a selection has no matching option", () => {
    const out = formatAskUserAnswer(request, { selected: ["zzz"], text: "", cancelled: false })
    expect(out).toContain("zzz")
  })

  it("flags an empty submission", () => {
    expect(formatAskUserAnswer(request, { selected: [], text: "  ", cancelled: false })).toMatch(
      /empty/
    )
  })
})

describe("parseAskUserArgs — rich visual AUQ", () => {
  it("preserves option descriptions, recommended flags, previews, step, and question visuals", () => {
    const parsed = parseAskUserArgs({
      header: "架构选型",
      context: "请先比较下方性能图表再决策。",
      question: "选择哪一种缓存方案？",
      step: { current: 2, total: 3 },
      visual: {
        kind: "chart",
        title: "P99 延迟对比 (ms)",
        chartSpec: {
          type: "bar",
          data: {
            values: [
              { k: "Redis", v: 4 },
              { k: "Mem", v: 1 },
            ],
          },
        },
      },
      options: [
        {
          value: "redis",
          label: "Redis 分布式缓存",
          description: "多节点一致，支持持久化",
          recommended: true,
          preview: "SET key val EX 300",
          previewFormat: "markdown",
        },
        {
          value: "local",
          label: "本地内存 LRU",
          description: "零网络开销，适合单机",
        },
      ],
      multiSelect: false,
      allowText: true,
    })
    expect(parsed.header).toBe("架构选型")
    expect(parsed.step).toEqual({ current: 2, total: 3 })
    expect(parsed.visual?.kind).toBe("chart")
    expect(parsed.options[0]).toMatchObject({
      value: "redis",
      recommended: true,
      description: "多节点一致，支持持久化",
      previewFormat: "markdown",
    })
  })
})

describe("a question asked on another device", () => {
  const request = parseAskUserArgs({
    question: "Which caches stay?",
    options: [
      { value: "r", label: "Redis", preview: "SET key" },
      { value: "m", label: "Memory" },
    ],
    multiSelect: true,
    allowText: false,
  })

  it("offers what the tool offers", () => {
    expect(askUserInputQuestion(request)).toEqual({
      id: "answer",
      question: "Which caches stay?",
      options: [{ label: "Redis", preview: "SET key" }, { label: "Memory" }],
      isOther: false,
      multiple: true,
    })
  })

  it("reads the choices back as the tool's own values", () => {
    expect(askUserAnswerFromInput(request, { answer: ["Redis", "Memory"] })).toEqual({
      selected: ["r", "m"],
      text: "",
      cancelled: false,
    })
  })

  it("keeps typed words apart from choices, and no answer as a dismissal", () => {
    expect(askUserAnswerFromInput(request, { answer: ["Redis", "and disk"] })).toEqual({
      selected: ["r"],
      text: "and disk",
      cancelled: false,
    })
    expect(askUserAnswerFromInput(request, undefined).cancelled).toBe(true)
  })
})
