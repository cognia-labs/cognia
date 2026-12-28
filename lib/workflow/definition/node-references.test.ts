import {
  expressionHead,
  mapExpressions,
  mapStrings,
  referencedSteps,
  remapNodeReferences,
} from "./node-references"

const ids = new Map([
  ["n1", "m1"],
  ["n2", "m2"],
])

describe("remapNodeReferences", () => {
  it("follows a step to its new id and keeps the path as written", () => {
    expect(
      remapNodeReferences(
        {
          url: "https://x/{{ $node['n1'].body.id }}?q={{$nodes[\"n2\"][0]['a b']}}",
          list: [{ value: "{{ $node[ 'n1' ].out.text }}" }],
          count: 3,
        },
        ids
      )
    ).toEqual({
      url: "https://x/{{ $node['m1'].body.id }}?q={{$nodes[\"m2\"][0]['a b']}}",
      list: [{ value: "{{ $node[ 'm1' ].out.text }}" }],
      count: 3,
    })
  })

  it("follows a step read by a script or by a per-item param without braces", () => {
    expect(
      remapNodeReferences(
        {
          code: "return upstream['n1'].x + upstream?.[\"n2\"] + other['n1']",
          key: "$node['n1'].id",
        },
        ids
      )
    ).toEqual({
      code: "return upstream['m1'].x + upstream?.[\"m2\"] + other['n1']",
      key: "$node['m1'].id",
    })
  })

  it("leaves other steps, other scopes and plain text alone", () => {
    const value = {
      other: "{{ $node['n9'].x }}",
      trigger: "{{ $trigger.payload.n1 }}",
      key: "{{ $static['n1'] }}",
      text: "n1 $node['n1']",
      open: "{{ $node['n1'].x",
    }
    expect(remapNodeReferences(value, ids)).toEqual(value)
  })

  it("does not follow a swap twice", () => {
    const swap = new Map([
      ["a", "b"],
      ["b", "a"],
    ])
    expect(remapNodeReferences("{{ $node['a'] }} {{ $node['b'] }}", swap)).toBe(
      "{{ $node['b'] }} {{ $node['a'] }}"
    )
  })
})

it("names the head of an expression", () => {
  expect(expressionHead(" $nodes['x'].y ")).toEqual({ name: "$nodes", id: "x" })
  expect(expressionHead("$item.id")).toEqual({ name: "$item" })
  expect(expressionHead("1 + 1")).toBeUndefined()
})

it("rewrites only the segments it is given an answer for", () => {
  expect(
    mapExpressions("{{ $item.a }}-{{ $loop.index }}", (_, { name }) =>
      name === "$item" ? " $trigger.payload.input.item " : undefined
    )
  ).toBe("{{ $trigger.payload.input.item }}-{{ $loop.index }}")
})

it("tells a string's place in the value", () => {
  const seen: string[] = []
  mapStrings(
    { a: ["x", { b: "y" }] },
    (text, path) => (seen.push(`${path.join(".")}=${text}`), text)
  )
  expect(seen).toEqual(["a.0=x", "a.1.b=y"])
})

it("finds every step a value refers to", () => {
  const params = {
    request: "{{ $node['state'].turnToken }} for {{ $nodes['who'].name }}",
    each: ["$node['item'].id", "plain text", "{{ $item.id }}"],
    script: "return upstream['list'].length + upstream?.[`sum`]",
    count: 3,
  }
  expect([...referencedSteps(params)].sort()).toEqual(["item", "list", "state", "sum", "who"])
  expect(referencedSteps(undefined).size).toBe(0)
})
