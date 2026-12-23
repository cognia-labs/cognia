import {
  evalToken,
  parseExpression,
  resolveDeep,
  resolveExpression,
  tokenize,
  type ExpressionScope,
} from "./expression"
import type { TriggerEvent } from "../../../types/workflow/visual"

const trigger: TriggerEvent = {
  workflowId: "wf_test",
  kind: "trigger.manual",
  payload: { text: "hello", count: 7 },
  originAt: 1_000_000,
}

const scope: ExpressionScope = {
  upstream: {
    n_a: { result: { value: 42, items: ["x", "y", "z"] } },
    n_b: { ok: true },
  },
  trigger,
  staticData: { counter: 5, nested: { deep: "v" } },
  params: { mode: "live" },
  nodes: {
    n_a: { result: { value: 42, items: ["x", "y", "z"] } },
    n_far: { summary: "distant" },
  },
}

describe("parseExpression", () => {
  it("returns a single literal for plain strings", () => {
    expect(parseExpression("hello")).toEqual([{ kind: "literal", value: "hello" }])
  })

  it("splits a single expression with surrounding text", () => {
    const segs = parseExpression("count is {{ $static.counter }} now")
    expect(segs).toHaveLength(3)
    expect(segs[0]).toEqual({ kind: "literal", value: "count is " })
    expect(segs[1]).toEqual({ kind: "expr", value: "$static.counter" })
    expect(segs[2]).toEqual({ kind: "literal", value: " now" })
  })

  it("treats unterminated braces as literal tail", () => {
    const segs = parseExpression("oops {{ $static")
    expect(segs[segs.length - 1].kind).toBe("literal")
  })
})

describe("tokenize", () => {
  it("handles $node['id'].field access", () => {
    expect(tokenize("$node['n_a'].result.value")).toEqual([
      { kind: "node", id: "n_a" },
      { kind: "field", name: "result" },
      { kind: "field", name: "value" },
    ])
  })

  it("handles $ident.field['key'][0] access", () => {
    expect(tokenize("$static.nested['deep']")).toEqual([
      { kind: "ident", name: "$static" },
      { kind: "field", name: "nested" },
      { kind: "key", name: "deep" },
    ])
  })

  it("returns [] on syntactic garbage", () => {
    expect(tokenize("not_dollar.x")).toEqual([])
    expect(tokenize("$node[no_quote]")).toEqual([])
    expect(tokenize("$static..x")).toEqual([])
  })
})

describe("evalToken", () => {
  it("walks $node accessors", () => {
    expect(evalToken("$node['n_a'].result.value", scope)).toBe(42)
    expect(evalToken("$node['n_a'].result.items[1]", scope)).toBe("y")
  })

  it("walks $static and $trigger and $params", () => {
    expect(evalToken("$static.counter", scope)).toBe(5)
    expect(evalToken("$trigger.payload.text", scope)).toBe("hello")
    expect(evalToken("$params.mode", scope)).toBe("live")
  })

  it("resolves $vars from the workflow variables map", () => {
    const withVars: ExpressionScope = { ...scope, variables: { API_BASE: "https://api.test" } }
    expect(evalToken("$vars.API_BASE", withVars)).toBe("https://api.test")
    // Missing var → undefined (not throwing); absent map → undefined.
    expect(evalToken("$vars.NOPE", withVars)).toBeUndefined()
    expect(evalToken("$vars.API_BASE", scope)).toBeUndefined()
  })

  it("returns undefined on missing paths instead of throwing", () => {
    expect(evalToken("$node['n_missing'].x", scope)).toBeUndefined()
    expect(evalToken("$static.absent.deep.path", scope)).toBeUndefined()
  })

  it("returns undefined on unknown identifier", () => {
    expect(evalToken("$nope.x", scope)).toBeUndefined()
  })
})

describe("resolveExpression", () => {
  it("returns the typed value when the input is a single expression", () => {
    expect(resolveExpression("{{ $node['n_a'].result.value }}", scope)).toBe(42)
    expect(resolveExpression("{{ $node['n_a'].result.items }}", scope)).toEqual(["x", "y", "z"])
  })

  it("concatenates strings when literals surround the expression", () => {
    expect(resolveExpression("text:{{ $static.counter }};done", scope)).toBe("text:5;done")
  })

  it("renders objects via JSON when concatenated as strings", () => {
    expect(resolveExpression("v={{ $node['n_a'].result }}", scope)).toContain('"value":42')
  })

  it("renders null/undefined as empty when concatenated", () => {
    expect(resolveExpression("a={{ $static.absent }}b", scope)).toBe("a=b")
  })

  it("returns plain strings unchanged when no expression is present", () => {
    expect(resolveExpression("plain text", scope)).toBe("plain text")
  })

  it("returns non-string inputs unchanged", () => {
    // The runtime calls resolveExpression on every leaf; non-strings pass.
    expect(resolveExpression(42 as unknown as string, scope)).toBe(42)
  })
})

describe("$nodes global scope", () => {
  it("reads a non-adjacent completed node through $nodes", () => {
    expect(resolveExpression("{{ $nodes['n_far'].summary }}", scope)).toBe("distant")
  })

  it("reads an ancestor further back than a direct predecessor through $node", () => {
    expect(resolveExpression("{{ $node['n_far'].summary }}", scope)).toBe("distant")
  })

  it("prefers the direct predecessor's output for $node, even when it is undefined", () => {
    const both: ExpressionScope = {
      ...scope,
      upstream: { n_a: "direct", n_b: undefined },
      nodes: { n_a: "global", n_b: "global" },
    }
    expect(evalToken("$node['n_a']", both)).toBe("direct")
    expect(evalToken("$nodes['n_a']", both)).toBe("global")
    expect(evalToken("$node['n_b']", both)).toBeUndefined()
  })

  it("resolves to undefined for nodes not yet completed", () => {
    expect(resolveExpression("{{ $nodes['n_future'].x }}", scope)).toBeUndefined()
  })

  it("resolves to undefined when the scope carries no nodes map (older callers)", () => {
    const bare: ExpressionScope = { ...scope }
    delete (bare as { nodes?: unknown }).nodes
    expect(resolveExpression("{{ $nodes['n_a'].result.value }}", bare)).toBeUndefined()
  })
})

describe("legacy `.out` references", () => {
  it.each([
    ["$node['n_a'].out.result.value", 42],
    ["$node['n_a'].out.result.items[1]", "y"],
    ["$nodes['n_far'].out.summary", "distant"],
    ["$node['n_far'].out.summary", "distant"],
  ])("reads %s from the node's raw output", (expr, expected) => {
    expect(evalToken(expr, scope)).toBe(expected)
  })

  it("resolves a bare `.out` to the whole output, whatever its type", () => {
    const local: ExpressionScope = { ...scope, upstream: { list: [1, 2], text: "hi", none: null } }
    expect(evalToken("$node['list'].out", local)).toEqual([1, 2])
    expect(evalToken("$node['list'].out[1]", local)).toBe(2)
    expect(evalToken("$node['text'].out", local)).toBe("hi")
    expect(evalToken("$node['none'].out", local)).toBeNull()
    expect(evalToken("$node['gone'].out.x", local)).toBeUndefined()
  })

  it("keeps an output's own `out` field addressable", () => {
    const local: ExpressionScope = {
      ...scope,
      upstream: { own: { out: { field: "inner" }, field: "outer" }, empty: { out: undefined } },
    }
    expect(evalToken("$node['own'].out.field", local)).toBe("inner")
    expect(evalToken("$node['own'].field", local)).toBe("outer")
    expect(evalToken("$node['empty'].out", local)).toBeUndefined()
  })

  it("applies to the first accessor of a node reference only", () => {
    expect(evalToken("$node['n_a'].result.out.value", scope)).toBeUndefined()
    expect(evalToken("$node['n_a'].out.out.result", scope)).toBeUndefined()
    expect(evalToken("$trigger.out.payload", scope)).toBeUndefined()
    expect(evalToken("$static.out.counter", scope)).toBeUndefined()
  })
})

describe("resolveDeep", () => {
  it("walks objects and arrays, resolving every string leaf", () => {
    const out = resolveDeep(
      {
        msg: "{{ $trigger.payload.text }}",
        list: ["{{ $node['n_a'].result.value }}", 7],
        nested: { value: "{{ $static.counter }}" },
      },
      scope
    )
    expect(out).toEqual({
      msg: "hello",
      list: [42, 7],
      nested: { value: 5 },
    })
  })

  it("preserves primitives untouched", () => {
    expect(resolveDeep(true, scope)).toBe(true)
    expect(resolveDeep(0, scope)).toBe(0)
    expect(resolveDeep(null, scope)).toBe(null)
  })
})

it("traverses only own workflow properties, including node maps and fallback identifiers", () => {
  const upstream = Object.create({ oldNode: "inherited", $alias: "inherited" })
  const inherited = { ...scope, upstream, nodes: upstream }
  for (const path of [
    "$node['oldNode']",
    "$nodes['oldNode']",
    "$alias",
    "$params.toString",
    "$params['constructor']",
  ]) {
    expect(evalToken(path, inherited)).toBeUndefined()
  }
  const source = JSON.parse('{"__proto__":{"label":"{{ $params.mode }}"}}')
  const result = resolveDeep(source, scope)
  expect(Object.getPrototypeOf(result)).toBe(Object.prototype)
  expect(Object.hasOwn(result, "__proto__")).toBe(true)
  expect(result["__proto__"]).toEqual({ label: "live" })
})
it("handles identifiers starting with node or nodes", () => {
  const local = { ...scope, upstream: { $nodeId: "a", $nodesList: [7] } }
  expect(evalToken("$nodeId", local)).toBe("a")
  expect(evalToken("$nodesList[0]", local)).toBe(7)
})

describe("start inputs under the old `payload.input` level", () => {
  const started = (payload: unknown, kind: TriggerEvent["kind"] = "trigger.manual") => ({
    ...scope,
    trigger: { ...trigger, kind, payload },
  })

  it("reads the same input whether or not the payload has the level", () => {
    for (const payload of [{ query: "V" }, { input: { query: "V" }, query: "V", appId: "a" }]) {
      expect(evalToken("$trigger.payload.input.query", started(payload))).toBe("V")
      expect(evalToken("$trigger.payload['input']['query']", started(payload))).toBe("V")
      expect(evalToken("$trigger.payload.input.missing", started(payload))).toBeUndefined()
    }
  })

  it("keeps reading the inputs beside a field that is itself named input", () => {
    const payload = { input: "text", lang: "en" }
    expect(evalToken("$trigger.payload.input", started(payload))).toBe("text")
    expect(evalToken("$trigger.payload.input.input", started(payload))).toBe("text")
    expect(evalToken("$trigger.payload.input.lang", started(payload))).toBe("en")
  })

  it("keeps a path the payload holds as written", () => {
    const payload = { input: { query: "inner" }, query: "outer" }
    expect(evalToken("$trigger.payload.input.query", started(payload))).toBe("inner")
  })

  it("does not hand out the whole payload for an input that was left out", () => {
    expect(evalToken("$trigger.payload.input", started({ query: "V" }))).toBeUndefined()
  })

  it("leaves other triggers alone", () => {
    const event = started({ body: "V" }, "trigger.webhook")
    expect(evalToken("$trigger.payload.input.body", event)).toBeUndefined()
  })
})
