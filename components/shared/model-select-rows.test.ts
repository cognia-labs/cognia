import type { ModelOption } from "@/lib/ai/model-options"
import {
  buildModelRows,
  groupByProvider,
  listModels,
  usefulFilters,
  type GroupedModel,
  type ModelProviderGroup,
  type ModelRowsInput,
} from "./model-select-rows"

describe("groupByProvider", () => {
  const opt = (over: Partial<ModelOption>): ModelOption => ({
    providerId: "anthropic",
    providerName: "Anthropic",
    modelId: "m1",
    modelName: "Model One",
    ...over,
  })

  it("preserves provider and model insertion order", () => {
    const groups = groupByProvider([
      opt({ providerId: "a", providerName: "A", modelId: "a1" }),
      opt({ providerId: "b", providerName: "B", modelId: "b1" }),
      opt({ providerId: "a", providerName: "A", modelId: "a2" }),
    ])
    expect(groups.map((g) => g.providerId)).toEqual(["a", "b"])
    expect(groups[0].models.map((m) => m.id)).toEqual(["a1", "a2"])
  })

  it("dedupes a repeated model within one provider", () => {
    const groups = groupByProvider([opt({ modelId: "m1" }), opt({ modelId: "m1" })])
    expect(groups[0].models).toHaveLength(1)
  })

  it("carries lifecycle restrictions and their explanation into grouped rows", () => {
    const disabledReason = jest.fn(() => "Retired · Suggested replacement: m2")
    const option = opt({ disabled: true, lifecycle: "retired", replacementModelId: "m2" })
    const groups = groupByProvider([option], disabledReason)
    expect(groups[0].models[0]).toMatchObject({
      disabled: true,
      disabledReason: "Retired · Suggested replacement: m2",
    })
    expect(disabledReason).toHaveBeenCalledWith(option)
  })
})

const CAPABILITIES = { tools: "Tool use", vision: "Vision", reasoning: "Reasoning" }
const LABELS = { routing: "Routing", favorites: "Favorites", recent: "Recent" }

const model = (id: string, over: Partial<GroupedModel> = {}): GroupedModel => ({
  id,
  name: id,
  ...over,
})
const provider = (
  providerId: string,
  models: GroupedModel[],
  over: Partial<ModelProviderGroup> = {}
): ModelProviderGroup => ({ providerId, providerName: providerId.toUpperCase(), models, ...over })

function build(groups: ModelProviderGroup[], over: Partial<ModelRowsInput> = {}) {
  const { rows, modelCount } = buildModelRows({
    listing: listModels(groups, CAPABILITIES),
    routing: [],
    hasNotice: false,
    favorites: [],
    recents: [],
    leadingProviderIds: new Set(),
    query: "",
    filters: new Set(),
    labels: LABELS,
    ...over,
  })
  return {
    modelCount,
    lines: rows.map((row) =>
      row.kind === "model"
        ? `${row.key}${row.selectable ? "" : " (off)"}`
        : row.kind === "heading"
          ? `# ${row.label}`
          : row.kind === "section"
            ? `## ${row.section.label}`
            : row.kind
    ),
  }
}

const NEEDS_SETUP = { status: "needs_setup", reason: "missing_credential" } as const

describe("buildModelRows", () => {
  it("lists every group under its heading, providers that need setup last", () => {
    const { lines, modelCount } = build([
      provider("a", [model("a1")], { availability: NEEDS_SETUP as never }),
      provider("b", [model("b1"), model("b2", { disabled: true })]),
    ])
    expect(lines).toEqual(["# B", "b:b1", "b:b2 (off)", "# A", "a:a1 (off)"])
    expect(modelCount).toBe(3)
  })

  it("promotes favorites, then recents, and lists each model once", () => {
    const { lines } = build(
      [
        provider(
          "a",
          ["1", "2", "3", "4"].map((id) => model(id))
        ),
      ],
      {
        favorites: ["a:3"],
        recents: ["a:3", "a:2", "a:gone"],
      }
    )
    expect(lines).toEqual(["# Favorites", "a:3", "# Recent", "a:2", "# A", "a:1", "a:4"])
  })

  it("keeps a favorite it cannot offer under the provider that explains why", () => {
    const { lines } = build(
      [
        provider("a", [model("1")], { availability: NEEDS_SETUP as never }),
        provider("b", [model("1", { disabled: true })]),
      ],
      { favorites: ["a:1", "b:1"] }
    )
    expect(lines).toEqual(["# B", "b:1 (off)", "# A", "a:1 (off)"])
  })

  it("never lists a caller's own groups as recents", () => {
    const { lines } = build(
      [
        provider(
          "agent",
          ["1", "2"].map((id) => model(id))
        ),
        provider(
          "b",
          ["1", "2"].map((id) => model(id))
        ),
      ],
      { recents: ["agent:1", "b:2"], leadingProviderIds: new Set(["agent"]) }
    )
    expect(lines.slice(0, 2)).toEqual(["# Recent", "b:2"])
    expect(lines).toContain("agent:1")
  })

  it.each([
    ["gpt5", ["o:gpt-5", "o:gpt-5-mini", "r:openai/gpt-5"]],
    ["GPT-5 openai", ["r:openai/gpt-5"]],
    ["vision", ["o:gpt-5-mini"]],
    ["sonnet 4.5", ["a:claude-sonnet-4-5"]],
    ["zzz", []],
  ])("finds %p by words, ids without punctuation and capability", (query, expected) => {
    const { lines } = build(
      [
        provider("r", [model("openai/gpt-5")]),
        provider("a", [model("claude-sonnet-4-5")]),
        provider("o", [model("gpt-5-mini", { supportsVision: true }), model("gpt-5")]),
      ],
      { query }
    )
    expect(lines.filter((line) => !line.startsWith("#"))).toEqual(expected)
  })

  it("puts the provider with the best match first and a match that cannot run last", () => {
    const { lines } = build(
      [
        provider("a", [model("gpt-5")], { availability: NEEDS_SETUP as never }),
        provider("b", [model("x-gpt-5-tuned")]),
        provider("c", [model("gpt-5")]),
      ],
      { query: "gpt-5" }
    )
    expect(lines).toEqual(["# C", "c:gpt-5", "# B", "b:x-gpt-5-tuned", "# A", "a:gpt-5 (off)"])
  })

  it("combines filters, and shows an empty section only without them", () => {
    const section = { id: "s", label: "Section" }
    const groups = [
      provider("a", [model("1", { supportsVision: true }), model("2", { supportsTools: true })]),
      provider("s", [], { section }),
    ]
    expect(build(groups).lines).toEqual(["# A", "a:1", "a:2", "## Section"])
    expect(build(groups, { filters: new Set(["vision"]) }).lines).toEqual(["# A", "a:1"])
    expect(build(groups, { filters: new Set(["vision", "tools"]) }).lines).toEqual([])
  })

  it("keeps a section's groups together while ranking them", () => {
    const section = { id: "s", label: "Section" }
    const { lines } = build(
      [
        provider("a", [model("my-k3")]),
        provider("s1", [model("k3-mini")], { section }),
        provider("s2", [model("k3")], { section }),
      ],
      { query: "k3" }
    )
    expect(lines).toEqual(["## Section", "# S2", "s2:k3", "# S1", "s1:k3-mini", "# A", "a:my-k3"])
  })

  it("matches the routing rows by their text", () => {
    const routing = [
      { kind: "auto" as const, text: "auto Pick by difficulty" },
      { kind: "inherit" as const, text: "reset default" },
    ]
    expect(build([], { routing }).lines).toEqual(["# Routing", "auto", "inherit"])
    expect(build([], { routing, query: "difficulty" }).lines).toEqual(["# Routing", "auto"])
  })
})

describe("usefulFilters", () => {
  it("offers a filter only where it narrows something", () => {
    const listing = listModels(
      [provider("a", [model("1", { supportsVision: true }), model("2", { disabled: true })])],
      CAPABILITIES
    )
    expect(usefulFilters(listing, new Set())).toEqual(["ready", "vision"])
    expect(usefulFilters(listing, new Set(["a:1"]))).toEqual(["favorites", "ready", "vision"])
  })
})
