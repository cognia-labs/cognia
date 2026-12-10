import { renderMermaidBlockSvg, rasterizeMermaidSvgToPngDataUrl } from "./mermaid-diagram"

describe("mermaid-diagram", () => {
  it("renders a flowchart LR Mermaid block into a crisp SVG with labels and dashed edges", () => {
    const rendered = renderMermaidBlockSvg(`
flowchart LR
  A[飞书卡片点击] -->|回调| B(ConnectorBus)
  B -.-> C[CardKit 原地刷新]
`)
    expect(rendered).not.toBeNull()
    expect(rendered!.nodeCount).toBe(3)
    expect(rendered!.edgeCount).toBe(2)
    expect(rendered!.svg).toContain("飞书卡片点击")
    expect(rendered!.svg).toContain("ConnectorBus")
    expect(rendered!.svg).toContain("CardKit 原地刷新")
    expect(rendered!.svg).toContain("stroke-dasharray")
  })

  it("returns null for unsupported Mermaid diagram types so callers keep the code fence", () => {
    expect(renderMermaidBlockSvg("sequenceDiagram\n  Alice->>Bob: Hi")).toBeNull()
    expect(renderMermaidBlockSvg("not a diagram")).toBeNull()
  })

  it("gracefully returns undefined when canvas is unavailable in Node", async () => {
    const rendered = renderMermaidBlockSvg("graph TD\n  A[One] --> B[Two]")!
    await expect(
      rasterizeMermaidSvgToPngDataUrl(rendered.svg, rendered.width, rendered.height)
    ).resolves.toBeUndefined()
  })
})
