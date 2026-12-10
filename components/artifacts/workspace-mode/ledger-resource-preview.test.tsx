/** @jest-environment jsdom */

import { render, screen } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

jest.mock("@/components/chat/markdown-renderer", () => ({
  MarkdownRenderer: ({ content, rhythm }: { content: string; rhythm?: string }) => (
    <article aria-label="markdown-preview" data-rhythm={rhythm}>
      {content}
    </article>
  ),
}))

import { blobPreview, LedgerResourcePreview, runnablePreview } from "./ledger-resource-preview"

describe("ledger-resource-preview helpers", () => {
  it("identifies runnable document media types", () => {
    expect(runnablePreview("text/html")).toBe(true)
    expect(runnablePreview("image/svg+xml")).toBe(true)
    expect(runnablePreview("text/markdown")).toBe(false)
    expect(runnablePreview("application/json")).toBe(false)
    expect(runnablePreview("image/png")).toBe(false)
    expect(runnablePreview("application/pdf")).toBe(false)
  })

  it("identifies blob-backed media types and keeps image/svg+xml on the sanitised text path", () => {
    expect(blobPreview("image/png")).toBe(true)
    expect(blobPreview("image/svg+xml")).toBe(false)
    expect(blobPreview("audio/mpeg")).toBe(true)
    expect(blobPreview("video/mp4")).toBe(true)
    expect(blobPreview("application/pdf")).toBe(true)
    expect(blobPreview("text/plain")).toBe(false)
    expect(blobPreview("text/html")).toBe(false)
    expect(blobPreview("text/markdown")).toBe(false)
    expect(blobPreview("application/json")).toBe(false)
    expect(blobPreview("application/octet-stream")).toBe(false)
  })
})

describe("LedgerResourcePreview", () => {
  it("renders markdown via MarkdownRenderer with document rhythm", () => {
    render(
      <LedgerResourcePreview
        resource={{ path: "README.md", mediaType: "text/markdown" }}
        content="# Hello"
        blobUrl={null}
        runSandboxed={false}
      />
    )
    const rendered = screen.getByRole("article", { name: "markdown-preview" })
    expect(rendered).toHaveTextContent("# Hello")
    expect(rendered).toHaveAttribute("data-rhythm", "document")
  })

  it("sanitizes HTML in a strict iframe by default and enables allow-scripts when runSandboxed is true", () => {
    const html = "<p>Safe</p><script>window.__xss = 1</script>"
    const { rerender } = render(
      <LedgerResourcePreview
        resource={{ path: "index.html", mediaType: "text/html" }}
        content={html}
        blobUrl={null}
        runSandboxed={false}
      />
    )

    const sanitizedFrame = screen.getByTitle("preview")
    expect(sanitizedFrame).toHaveAttribute("sandbox", "")
    const sanitizedDoc = sanitizedFrame.getAttribute("srcdoc") ?? ""
    expect(sanitizedDoc).toContain("<p>Safe</p>")
    expect(sanitizedDoc).not.toContain("<script>")
    expect(sanitizedDoc).not.toContain("script-src 'unsafe-inline'")

    rerender(
      <LedgerResourcePreview
        resource={{ path: "index.html", mediaType: "text/html" }}
        content={html}
        blobUrl={null}
        runSandboxed={true}
      />
    )

    const sandboxedFrame = screen.getByTitle("preview")
    expect(sandboxedFrame).toHaveAttribute("sandbox", "allow-scripts")
    const sandboxedDoc = sandboxedFrame.getAttribute("srcdoc") ?? ""
    expect(sandboxedDoc).toContain("<script>window.__xss = 1</script>")
    expect(sandboxedDoc).toContain("script-src 'unsafe-inline'")
  })

  it("sanitizes SVG markup when static and allows raw SVG when sandboxed", () => {
    const svg = '<svg><circle r="5" /><script>alert(1)</script></svg>'
    const { rerender } = render(
      <LedgerResourcePreview
        resource={{ path: "diagram.svg", mediaType: "image/svg+xml" }}
        content={svg}
        blobUrl={null}
        runSandboxed={false}
      />
    )

    const staticFrame = screen.getByTitle("preview")
    expect(staticFrame).toHaveAttribute("sandbox", "")
    expect(staticFrame.getAttribute("srcdoc")).toContain("<circle")
    expect(staticFrame.getAttribute("srcdoc")).not.toContain("<script>")

    rerender(
      <LedgerResourcePreview
        resource={{ path: "diagram.svg", mediaType: "image/svg+xml" }}
        content={svg}
        blobUrl={null}
        runSandboxed={true}
      />
    )
    const sandboxedFrame = screen.getByTitle("preview")
    expect(sandboxedFrame).toHaveAttribute("sandbox", "allow-scripts")
    expect(sandboxedFrame.getAttribute("srcdoc")).toContain("<script>alert(1)</script>")
  })

  it("pretty-prints valid JSON and falls back to raw text on invalid JSON", () => {
    const { rerender, container } = render(
      <LedgerResourcePreview
        resource={{ path: "data.json", mediaType: "application/json" }}
        content='{"a":1,"b":[true]}'
        blobUrl={null}
        runSandboxed={false}
      />
    )
    expect(container.querySelector("pre")?.textContent).toBe(
      JSON.stringify({ a: 1, b: [true] }, null, 2)
    )

    rerender(
      <LedgerResourcePreview
        resource={{ path: "broken.json", mediaType: "application/json" }}
        content="{broken"
        blobUrl={null}
        runSandboxed={false}
      />
    )
    expect(container.querySelector("pre")?.textContent).toBe("{broken")
  })

  it("renders image, audio, video, and PDF previews from blobUrl", () => {
    const { rerender, container } = render(
      <LedgerResourcePreview
        resource={{ path: "photo.png", mediaType: "image/png" }}
        content={null}
        blobUrl="blob:photo"
        runSandboxed={false}
      />
    )
    const img = screen.getByRole("img", { name: "photo.png" })
    expect(img).toHaveAttribute("src", "blob:photo")

    rerender(
      <LedgerResourcePreview
        resource={{ path: "clip.mp3", mediaType: "audio/mpeg" }}
        content={null}
        blobUrl="blob:audio"
        runSandboxed={false}
      />
    )
    const audio = container.querySelector("audio")
    expect(audio).not.toBeNull()
    expect(audio).toHaveAttribute("src", "blob:audio")
    expect(audio).toHaveAttribute("controls")

    rerender(
      <LedgerResourcePreview
        resource={{ path: "movie.mp4", mediaType: "video/mp4" }}
        content={null}
        blobUrl="blob:video"
        runSandboxed={false}
      />
    )
    const video = container.querySelector("video")
    expect(video).not.toBeNull()
    expect(video).toHaveAttribute("src", "blob:video")
    expect(video).toHaveAttribute("controls")

    rerender(
      <LedgerResourcePreview
        resource={{ path: "report.pdf", mediaType: "application/pdf" }}
        content={null}
        blobUrl="blob:pdf"
        runSandboxed={false}
      />
    )
    const pdfFrame = screen.getByTitle("report.pdf")
    expect(pdfFrame).toHaveAttribute("src", "blob:pdf")
    expect(pdfFrame).toHaveAttribute("sandbox", "")
  })

  it.each([
    ["markdown with null content", { path: "a.md", mediaType: "text/markdown" }, null, null],
    ["html with null content", { path: "a.html", mediaType: "text/html" }, null, null],
    ["json with null content", { path: "a.json", mediaType: "application/json" }, null, null],
    ["image without blobUrl", { path: "a.png", mediaType: "image/png" }, null, null],
    ["pdf without blobUrl", { path: "a.pdf", mediaType: "application/pdf" }, null, null],
    [
      "unsupported binary type",
      { path: "a.bin", mediaType: "application/octet-stream" },
      "x",
      "blob:x",
    ],
  ])("shows previewUnavailable for %s", (_label, resource, content, blobUrl) => {
    render(
      <LedgerResourcePreview
        resource={resource}
        content={content}
        blobUrl={blobUrl}
        runSandboxed={false}
      />
    )
    expect(screen.getByText("previewUnavailable")).toBeInTheDocument()
  })
})
