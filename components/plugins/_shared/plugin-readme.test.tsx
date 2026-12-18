/**
 * @jest-environment jsdom
 */

import { render, screen } from "@testing-library/react"
import type { MarkdownDocumentAssets } from "@/components/chat/markdown-renderer"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

jest.mock("@/lib/tauri/opener", () => ({ openExternal: jest.fn() }))

let lastRendererProps: Record<string, unknown> | null = null
jest.mock("@/components/chat/markdown-renderer", () => ({
  MarkdownRenderer: (props: Record<string, unknown>) => {
    lastRendererProps = props
    const assets = props.documentAssets as MarkdownDocumentAssets
    return (
      <div data-testid="markdown">
        {assets.renderMedia({ src: "./docs/flow.png", alt: "Flow" })}
        {assets.renderMedia({ src: "https://cdn.example.com/x.png", alt: "Remote" })}
      </div>
    )
  },
}))

type MediaState = { status: string; url?: string; load: () => void }
const mediaStates = new Map<string, MediaState>()
const calls: Array<{ source: string | null; options: Record<string, unknown> }> = []
jest.mock("@/hooks/plugins/use-plugin-media", () => ({
  usePluginMedia: (source: string | null, options: Record<string, unknown>) => {
    calls.push({ source, options })
    return (source && mediaStates.get(source)) ?? { status: "loading", load: jest.fn() }
  },
}))

jest.mock("@/components/chat/renderers/image-block", () => ({
  ImageBlock: ({ src, alt }: { src: string; alt: string }) => (
    <div data-testid="image-block" data-src={src} data-alt={alt} />
  ),
}))
jest.mock("@/components/chat/renderers/video-block", () => ({ VideoBlock: () => null }))
jest.mock("@/components/chat/renderers/audio-block", () => ({ AudioBlock: () => null }))

import { PluginReadme, readmeMediaSource } from "./plugin-readme"
import { readmeRepositoryBase } from "@/lib/plugin/utils/readme-assets"

beforeEach(() => {
  mediaStates.clear()
  calls.length = 0
  lastRendererProps = null
})

describe("readmeMediaSource", () => {
  const base = readmeRepositoryBase("https://github.com/acme/tool")

  it("reads relative media from the install root when installed", () => {
    expect(readmeMediaSource("./docs/a.png", "/plugins/acme", base)).toBe("docs/a.png")
  })

  it("resolves relative media to the repository when not installed", () => {
    expect(readmeMediaSource("docs/a.png", undefined, base)).toBe(
      "https://raw.githubusercontent.com/acme/tool/HEAD/docs/a.png"
    )
    expect(readmeMediaSource("docs/a.png", undefined, null)).toBeNull()
  })

  it("keeps https and data sources and refuses everything else", () => {
    expect(readmeMediaSource("https://x.dev/a.png", undefined, null)).toBe("https://x.dev/a.png")
    expect(readmeMediaSource("data:image/png;base64,AA", undefined, null)).toBe(
      "data:image/png;base64,AA"
    )
    expect(readmeMediaSource("http://x.dev/a.png", undefined, null)).toBeNull()
    expect(readmeMediaSource("javascript:alert(1)", undefined, null)).toBeNull()
  })
})

describe("PluginReadme", () => {
  it("renders third-party Markdown untrusted with Mermaid on and says so", () => {
    render(<PluginReadme content="# Hi" trusted={false} />)
    expect(lastRendererProps).toMatchObject({ untrusted: true, enableMermaid: true })
    expect(screen.getByTestId("plugin-readme-sandbox-notice")).toBeInTheDocument()
  })

  it("renders a built-in plugin's README trusted, without the notice", () => {
    render(<PluginReadme content="# Hi" trusted />)
    expect(lastRendererProps).toMatchObject({ untrusted: false })
    expect(screen.queryByTestId("plugin-readme-sandbox-notice")).toBeNull()
  })

  it("reads packaged images through the media reader and shows them in the chat's ImageBlock", () => {
    mediaStates.set("docs/flow.png", { status: "ready", url: "blob:flow", load: jest.fn() })
    render(<PluginReadme content="x" trusted={false} pluginId="acme" pluginRoot="/plugins/acme" />)
    const local = calls.find((call) => call.source === "docs/flow.png")
    expect(local?.options).toMatchObject({ pluginId: "acme", pluginRoot: "/plugins/acme" })
    expect(screen.getByTestId("image-block")).toHaveAttribute("data-src", "blob:flow")
  })

  it("defers remote images behind the placeholder without passing the install root", () => {
    mediaStates.set("https://cdn.example.com/x.png", { status: "blocked", load: jest.fn() })
    render(<PluginReadme content="x" trusted={false} pluginId="acme" pluginRoot="/plugins/acme" />)
    const remote = calls.find((call) => call.source === "https://cdn.example.com/x.png")
    expect(remote?.options).toMatchObject({ remote: "deferred", pluginRoot: undefined })
    expect(screen.getByTestId("plugin-media-remote")).toBeInTheDocument()
  })

  it("resolves relative links to the repository", () => {
    render(<PluginReadme content="x" trusted={false} repository="https://github.com/acme/tool" />)
    const assets = lastRendererProps?.documentAssets as MarkdownDocumentAssets
    expect(assets.resolveHref?.("docs/guide.md")).toBe(
      "https://github.com/acme/tool/blob/HEAD/docs/guide.md"
    )
  })
})
