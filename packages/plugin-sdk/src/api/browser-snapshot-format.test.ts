import type { BrowserSnapshot } from "@cognia/plugin-contract/lib/browser/protocol"
import { diffSnapshotYaml, formatSnapshotYaml } from "./browser-snapshot-format"

function makeSnapshot(overrides: Partial<BrowserSnapshot> = {}): BrowserSnapshot {
  return {
    generation: 1,
    url: "https://app.example.com/settings",
    title: "Settings",
    nodes: [
      {
        ref: "g1e1",
        role: "link",
        name: "Home",
        tag: "a",
        rect: { x: 0, y: 0, width: 60, height: 24 },
        value: null,
        state: { disabled: false, checked: null, expanded: null },
        depth: 1,
      },
      {
        ref: "g1e2",
        role: "textbox",
        name: "Display name",
        tag: "input",
        rect: { x: 0, y: 40, width: 200, height: 32 },
        value: "Ada",
        state: { disabled: false, checked: null, expanded: null },
        depth: 2,
      },
      {
        ref: "g1e3",
        role: "checkbox",
        name: "Notifications",
        tag: "input",
        rect: { x: 0, y: 80, width: 20, height: 20 },
        value: null,
        state: { disabled: false, checked: true, expanded: null },
        depth: 2,
      },
      {
        ref: "g1e4",
        role: "button",
        name: "Save",
        tag: "button",
        rect: { x: 0, y: 120, width: 80, height: 32 },
        value: null,
        state: { disabled: true, checked: null, expanded: false },
        frame: true,
        depth: 0,
      },
    ],
    ...overrides,
  }
}

describe("formatSnapshotYaml", () => {
  it("renders indented hierarchical ARIA YAML with compact attributes and clipped summary", () => {
    const yaml = formatSnapshotYaml(
      makeSnapshot({
        blockedDomains: ["tracker.example"],
        clipped: { above: 2, below: 5, total: 7 },
      })
    )
    expect(yaml).toBe(
      [
        '- page "Settings" (https://app.example.com/settings) [gen=1]',
        "  # blocked: tracker.example",
        '    - link "Home" [ref=g1e1]',
        '      - textbox "Display name" [ref=g1e2] value="Ada"',
        '      - checkbox "Notifications" [ref=g1e3] checked',
        '  - button "Save" [ref=g1e4] disabled collapsed [frame]',
        "  # clipped: 2 above, 5 below (7 total off-viewport)",
      ].join("\n")
    )
  })

  it("never exposes a value for secret nodes", () => {
    const yaml = formatSnapshotYaml(
      makeSnapshot({
        nodes: [
          {
            ref: "g1e1",
            role: "textbox",
            name: "Password",
            tag: "input",
            rect: { x: 0, y: 0, width: 100, height: 20 },
            value: "should-not-appear",
            secret: true,
            state: { disabled: false, checked: null, expanded: null },
          },
        ],
      })
    )
    expect(yaml).toContain("[secret]")
    expect(yaml).not.toContain("should-not-appear")
  })
})

describe("diffSnapshotYaml", () => {
  it("reports added, changed, and removed nodes compactly on the same URL", () => {
    const prev = makeSnapshot({ generation: 1 })
    const curr = makeSnapshot({
      generation: 2,
      nodes: [
        { ...prev.nodes[0], ref: "g2e1" },
        { ...prev.nodes[1], ref: "g2e2", value: "Grace" },
        { ...prev.nodes[2], ref: "g2e3" },
        {
          ref: "g2e4",
          role: "status",
          name: "Saved!",
          tag: "div",
          rect: { x: 0, y: 160, width: 100, height: 20 },
          value: null,
          state: { disabled: false, checked: null, expanded: null },
          depth: 1,
        },
      ],
    })

    const diff = diffSnapshotYaml(prev, curr)
    expect(diff.changed).toBe(true)
    expect(diff.full).toBe(false)
    expect(diff.added).toBe(1)
    expect(diff.changedCount).toBe(1)
    expect(diff.removed).toBe(1)
    expect(diff.unchanged).toBe(2)
    expect(diff.yaml).toContain("- diff (https://app.example.com/settings) [gen=1->2]")
    expect(diff.yaml).toContain('+ - status "Saved!" [ref=g2e4]')
    expect(diff.yaml).toContain('~ - textbox "Display name" [ref=g2e2] value="Grace"')
    expect(diff.yaml).toContain('- button "Save"')
    expect(diff.yaml).toContain("# unchanged: 2 nodes")
  })

  it("reports unchanged state cleanly when nothing mutated", () => {
    const prev = makeSnapshot({ generation: 1 })
    const curr = makeSnapshot({
      generation: 2,
      nodes: prev.nodes.map((node, index) => ({ ...node, ref: `g2e${index + 1}` })),
    })
    const diff = diffSnapshotYaml(prev, curr)
    expect(diff.changed).toBe(false)
    expect(diff.full).toBe(false)
    expect(diff.yaml).toContain("unchanged: 4 nodes; refs shifted g1 -> g2")
  })

  it("falls back to a full snapshot YAML when the URL changed", () => {
    const prev = makeSnapshot({ generation: 1, url: "https://app.example.com/a" })
    const curr = makeSnapshot({ generation: 2, url: "https://app.example.com/b" })
    const diff = diffSnapshotYaml(prev, curr)
    expect(diff.changed).toBe(true)
    expect(diff.full).toBe(true)
    expect(diff.yaml).toContain('- page "Settings" (https://app.example.com/b) [gen=2]')
  })
})
