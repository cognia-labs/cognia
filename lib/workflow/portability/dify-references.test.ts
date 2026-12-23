import { createDifyReport } from "./dify-issues"
import {
  createDifyReferences,
  difyOutputSchema,
  type DifyReferenceScope,
  type DifySourceNode,
} from "./dify-references"

const SITE = { path: "node.data" }

function setup(
  nodes: Record<string, DifySourceNode>,
  options: Partial<Pick<DifyReferenceScope, "chatflow" | "toolKinds" | "variables">> = {}
) {
  const report = createDifyReport()
  const references = createDifyReferences({
    nodes: new Map(Object.entries(nodes)),
    toolKinds: new Map(),
    variables: new Set(["REGION"]),
    chatflow: true,
    ...options,
    report,
  })
  return { references, blockers: report.blockers, warnings: report.warnings }
}

const node = (type: string, data: Record<string, unknown> = {}, parentId?: string) => ({
  type,
  data,
  ...(parentId ? { parentId } : {}),
})

const GRAPH = {
  start: node("start", {
    variables: [
      { variable: "query", type: "paragraph" },
      { variable: "item", type: "text-input" },
      { variable: "options", type: "json_object" },
      { variable: "doc", type: "file" },
    ],
  }),
  llm: node("llm"),
  http: node("http-request"),
  classify: node("question-classifier"),
  extract: node("parameter-extractor", { parameters: [{ name: "city" }] }),
  human: node("human-input", { inputs: [{ output_variable_name: "note" }] }),
  kb: node("knowledge-retrieval"),
  tool: node("tool"),
  check: node("if-else"),
  code: node("code"),
  each: node("iteration", { iterator_selector: ["kb", "result"] }),
  rows: node("iteration", { iterator_selector: ["start", "options"] }),
}

describe("references with no counterpart", () => {
  it.each([
    ["llm", "reasoning_content"],
    ["llm", "files"],
    ["llm", "structured_output"],
    ["llm", "usage", "total_price"],
    ["llm", "text", "length"],
    ["llm", "error_message"],
    ["llm", "constructor"],
    ["http", "files"],
    ["classify", "usage"],
    ["extract", "__usage"],
    ["extract", "country"],
    ["human", "__rendered_content"],
    ["human", "phone"],
    ["kb", "results"],
    ["tool", "files"],
    ["check", "result"],
    ["start", "missing"],
    ["start", "doc", "name"],
    ["sys", "files"],
    ["sys", "user_id"],
    ["env", "OTHER"],
    ["conversation", "topic"],
    ["gone", "text"],
  ])("blocks the import for %s.%s", (...selector) => {
    const { references, blockers } = setup(GRAPH)
    expect(references.value(selector, SITE)).toBe("")
    expect(references.template(`See {{#${selector.join(".")}#}}`, SITE)).toBe("See ")
    expect(blockers).toEqual([
      expect.objectContaining({
        code: "unsupported_reference",
        path: "node.data",
        message: `Dify reference ${selector.join(".")} has no counterpart in Cognia`,
      }),
    ])
  })

  it("leaves a reference to a node that cannot be imported to that node's own blocker", () => {
    const { references, blockers } = setup(GRAPH)
    expect(references.value(["code", "result"], SITE)).toBe("")
    expect(blockers).toEqual([])
  })

  it("does not take a system variable outside a chat for the visitor's message", () => {
    const { references, blockers } = setup(GRAPH, { chatflow: false })
    expect(references.value(["sys", "query"], SITE)).toBe("")
    expect(blockers).toHaveLength(1)
    expect(references.value(["sys", "workflow_id"], SITE)).toBe("{{ $trigger.workflowId }}")
  })

  it("blocks a special reference its caller did not fill in", () => {
    const { references, blockers } = setup(GRAPH)
    references.template("{{#histories#}}", SITE)
    expect(blockers).toEqual([expect.objectContaining({ code: "unsupported_reference" })])
  })

  it("treats a missing selector as nothing to translate", () => {
    const { references, blockers } = setup(GRAPH)
    expect(references.value(undefined, SITE)).toBe("")
    expect(references.text([], SITE)).toBe("")
    expect(blockers).toEqual([])
  })
})

describe("iteration variables", () => {
  const inside = (iterationId: string) => ({ ...SITE, iterationId })

  it("reads the current item and its fields", () => {
    const { references, blockers } = setup(GRAPH)
    expect(references.value(["rows", "item"], inside("rows"))).toBe("{{ $item }}")
    expect(references.value(["rows", "item", "a", "b"], inside("rows"))).toBe(
      '{{ $item["a"]["b"] }}'
    )
    expect(references.value(["rows", "index"], inside("rows"))).toBe("{{ $loop.index }}")
    expect(blockers).toEqual([])
  })

  it("names a retrieved passage's fields the way Cognia does", () => {
    const { references, blockers } = setup(GRAPH)
    expect(references.value(["each", "item", "metadata", "score"], inside("each"))).toBe(
      '{{ $item["score"] }}'
    )
    expect(blockers).toEqual([])
    references.value(["each", "item", "metadata", "document_name"], inside("each"))
    expect(blockers).toHaveLength(1)
  })

  it("does not confuse an outer iteration's item, or a start field named item, with $item", () => {
    const { references, blockers } = setup(GRAPH)
    expect(references.value(["start", "item"], inside("rows"))).toBe(
      '{{ $trigger.payload["item"] }}'
    )
    expect(blockers).toEqual([])
    expect(references.value(["each", "item"], inside("rows"))).toBe("")
    expect(blockers).toHaveLength(1)
  })
})

describe("text settings", () => {
  it("joins a lone reference into text unless Cognia returns text there", () => {
    const { references } = setup(GRAPH)
    expect(references.text(["llm", "text"], SITE)).toBe('{{ $node["llm"]["completion"] }}')
    expect(references.text(["http", "status_code"], SITE)).toBe('{{ $node["http"]["status"] }}{{}}')
    expect(references.template("{{#http.status_code#}}", SITE)).toBe(
      '{{ $node["http"]["status"] }}{{}}'
    )
    expect(references.template("Got {{#http.status_code#}}", SITE)).toBe(
      'Got {{ $node["http"]["status"] }}'
    )
    expect(references.value(["http", "status_code"], SITE)).toBe('{{ $node["http"]["status"] }}')
    // Dify's body is text wherever it is read; Cognia parses a JSON one.
    expect(references.value(["http", "body"], SITE)).toBe('{{ $node["http"]["body"] }}{{}}')
  })

  it("translates plain Jinja variables and blocks the rest", () => {
    const variables = [{ variable: "options", value_selector: ["start", "options"] }]
    const { references, blockers } = setup(GRAPH)
    expect(references.jinja("{{ options.size }} of {{options}}", variables, SITE)).toBe(
      '{{ $trigger.payload["options"]["size"] }} of {{ $trigger.payload["options"] }}'
    )
    expect(references.jinja("{{ options }}", variables, SITE)).toBe(
      '{{ $trigger.payload["options"] }}{{}}'
    )
    expect(blockers).toEqual([])
    for (const template of [
      "{% for o in options %}x{% endfor %}",
      "{{ options | length }}",
      "{{ unknown }}",
    ]) {
      const strict = setup(GRAPH)
      strict.references.jinja(template, variables, SITE)
      expect(strict.blockers).toHaveLength(1)
    }
  })
})

describe("a node that failed", () => {
  const defaults = (values: Record<string, unknown>) => new Map(Object.entries(values))

  it("reads the error of a node with a fail branch, and only there", () => {
    const { references, warnings, blockers } = setup({
      http: node("http-request", { error_strategy: "fail-branch" }),
      llm: node("llm", { error_strategy: "default-value" }),
    })
    expect(references.value(["http", "error_message"], SITE)).toBe('{{ $node["http"]["error"] }}')
    expect(references.value(["http", "error_type"], SITE)).toBe('{{ $node["http"]["errorType"] }}')
    expect(warnings.map((warning) => warning.reason)).toEqual([
      "errorTextDiffers",
      "errorTextDiffers",
    ])
    expect(blockers).toEqual([])
    references.value(["llm", "error_message"], SITE)
    expect(blockers).toHaveLength(1)
  })

  it("names default values the way its references read them", () => {
    const { references, blockers } = setup(GRAPH)
    expect(references.fallback("llm", defaults({ text: "Sorry" }), SITE)).toEqual({
      completion: "Sorry",
    })
    expect(
      references.fallback(
        "http",
        defaults({ body: "none", status_code: 500, headers: { "X-Page": "1" } }),
        SITE
      )
    ).toEqual({ body: "none", status: 500, headers: { "x-page": "1" } })
    expect(blockers).toEqual([])
    references.fallback("llm", defaults({ files: [] }), SITE)
    expect(blockers).toEqual([
      expect.objectContaining({ reason: "defaultValueUnsupported", values: { field: "files" } }),
    ])
  })

  it("keeps an MCP tool's two results apart and joins a plugin tool's", () => {
    const mcp = setup(GRAPH, { toolKinds: new Map([["tool", "mcp"]]) })
    expect(mcp.references.fallback("tool", defaults({ text: "none", json: [1] }), SITE)).toEqual({
      content: [{ type: "text", text: "none" }],
      structuredContent: [1],
    })
    expect(mcp.warnings).toEqual([])

    const plugin = setup(GRAPH, { toolKinds: new Map([["tool", "plugin"]]) })
    expect(plugin.references.fallback("tool", defaults({ text: "none", json: [] }), SITE)).toEqual({
      data: "none",
    })
    expect(plugin.references.fallback("tool", defaults({ text: "", json: [1] }), SITE)).toEqual({
      data: [1],
    })
    expect(plugin.warnings).toEqual([expect.objectContaining({ reason: "defaultValueShared" })])
    expect(plugin.blockers).toEqual([])
    plugin.references.fallback("tool", defaults({ text: "none", json: [1] }), SITE)
    expect(plugin.blockers).toEqual([expect.objectContaining({ reason: "defaultValueConflict" })])
  })
})

describe("reports", () => {
  it("names a difference once per setting", () => {
    const { references, warnings } = setup(GRAPH, { toolKinds: new Map([["tool", "mcp"]]) })
    expect(references.template("{{#tool.text#}} {{#tool.text#}}", SITE)).toBe(
      '{{ $node["tool"]["content"][0]["text"] }} {{ $node["tool"]["content"][0]["text"] }}'
    )
    references.value(["tool", "text"], { path: "other.data" })
    expect(warnings.map((warning) => [warning.code, warning.path])).toEqual([
      ["reference_differs", "node.data"],
      ["reference_differs", "other.data"],
    ])
  })
})

it("reads the structured output schema only while it is on", () => {
  const structured_output = { schema: { type: "object" } }
  expect(difyOutputSchema({ structured_output_enabled: true, structured_output })).toEqual({
    type: "object",
  })
  expect(difyOutputSchema({ structured_output_enabled: false, structured_output })).toBeUndefined()
})
