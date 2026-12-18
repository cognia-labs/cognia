/**
 * @jest-environment jsdom
 */

import { fireEvent, render, screen } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${JSON.stringify(vars)}` : key,
}))

jest.mock("@/lib/tauri/opener", () => ({ openExternal: jest.fn() }))

type MediaState = {
  status: "idle" | "loading" | "ready" | "blocked" | "error"
  url?: string
  mime?: string
  load: () => void
}
const mediaStates = new Map<string, MediaState>()
const usePluginMediaCalls: Array<{ source: string | null; options: Record<string, unknown> }> = []
jest.mock("@/hooks/plugins/use-plugin-media", () => ({
  usePluginMedia: (source: string | null, options: Record<string, unknown>) => {
    usePluginMediaCalls.push({ source, options })
    return (source && mediaStates.get(source)) ?? { status: "idle", load: jest.fn() }
  },
}))

jest.mock("@/components/chat/renderers/video-block", () => ({
  VideoBlock: ({ src, poster }: { src: string; poster?: string }) => (
    <div data-testid="video-block" data-src={src} data-poster={poster} />
  ),
}))
jest.mock("@/components/chat/renderers/audio-block", () => ({
  AudioBlock: ({ src }: { src: string }) => <div data-testid="audio-block" data-src={src} />,
}))

const register = jest.fn(() => () => undefined)
const open = jest.fn()
let provideCollection = true
jest.mock("@/components/chat/renderers/message-image-collection", () => ({
  useMessageImageCollection: () => (provideCollection ? { register, open } : null),
  MessageImageCollectionProvider: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="own-collection">{children}</div>
  ),
}))

import { PluginMediaGallery } from "./plugin-media-gallery"

beforeEach(() => {
  mediaStates.clear()
  usePluginMediaCalls.length = 0
  register.mockClear()
  open.mockClear()
  provideCollection = true
})

describe("PluginMediaGallery", () => {
  it("renders nothing without previews", () => {
    const { container } = render(<PluginMediaGallery manifest={{ id: "x" }} />)
    expect(container).toBeEmptyDOMElement()
  })

  it("draws one tile per media item and screenshot, with kind and theme badges", () => {
    mediaStates.set("shots/panel.png", {
      status: "ready",
      url: "blob:panel",
      mime: "image/png",
      load: jest.fn(),
    })
    render(
      <PluginMediaGallery
        manifest={{
          media: [
            { type: "image", src: "shots/panel.png", caption: "Panel", theme: "dark" },
            { type: "video", src: "media/tour.mp4" },
          ],
          screenshots: ["shots/other.webp"],
        }}
        pluginId="acme"
        pluginRoot="/plugins/acme"
      />
    )
    const tiles = screen.getAllByTestId("plugin-media-tile")
    expect(tiles.map((tile) => tile.getAttribute("data-kind"))).toEqual(["image", "video", "image"])
    expect(tiles[0]).toHaveTextContent("PNG")
    expect(tiles[0]).toHaveTextContent("Panel")
    expect(screen.getByRole("img", { name: "theme.dark" })).toBeInTheDocument()
    expect(tiles[1]).toHaveTextContent("VIDEO")
    expect(tiles[2]).toHaveTextContent("WEBP")
  })

  it("loads packaged files from the install root and keeps remote ones deferred", () => {
    render(
      <PluginMediaGallery
        manifest={{ screenshots: ["shots/a.png", "https://cdn.example.com/b.png"] }}
        pluginId="acme"
        pluginRoot="/plugins/acme"
      />
    )
    const sources = usePluginMediaCalls.filter((call) => call.source !== null)
    expect(sources.map((call) => call.source)).toEqual(
      expect.arrayContaining(["shots/a.png", "https://cdn.example.com/b.png"])
    )
    for (const call of sources) {
      expect(call.options).toMatchObject({
        pluginId: "acme",
        pluginRoot: "/plugins/acme",
        remote: "deferred",
      })
    }
  })

  it("shows a blocked remote item as the anti-tracking placeholder", () => {
    const load = jest.fn()
    mediaStates.set("https://cdn.example.com/b.png", { status: "blocked", load })
    render(<PluginMediaGallery manifest={{ screenshots: ["https://cdn.example.com/b.png"] }} />)
    fireEvent.click(screen.getByTestId("plugin-media-load-once"))
    expect(load).toHaveBeenCalled()
  })

  it("resolves relative sources of an entry that is not installed", () => {
    render(
      <PluginMediaGallery
        manifest={{ screenshots: ["shots/a.png", "shots/gone.png"] }}
        resolveRelative={(src) =>
          src.includes("gone") ? null : `https://raw.githubusercontent.com/acme/x/HEAD/${src}`
        }
      />
    )
    expect(usePluginMediaCalls.map((call) => call.source)).toContain(
      "https://raw.githubusercontent.com/acme/x/HEAD/shots/a.png"
    )
    // An unresolvable one is an error tile, not a broken image.
    expect(screen.getAllByTestId("plugin-media-error")).toHaveLength(1)
  })

  it("plays a ready video in the chat's VideoBlock with its poster", () => {
    mediaStates.set("media/tour.mp4", { status: "ready", url: "blob:tour", load: jest.fn() })
    mediaStates.set("media/poster.png", { status: "ready", url: "blob:poster", load: jest.fn() })
    render(
      <PluginMediaGallery
        manifest={{ media: [{ type: "video", src: "media/tour.mp4", poster: "media/poster.png" }] }}
        pluginId="acme"
        pluginRoot="/plugins/acme"
      />
    )
    const video = screen.getByTestId("video-block")
    expect(video).toHaveAttribute("data-src", "blob:tour")
    expect(video).toHaveAttribute("data-poster", "blob:poster")
  })

  it("puts ready images into the shared image collection and opens its viewer", () => {
    mediaStates.set("shots/a.png", { status: "ready", url: "blob:a", load: jest.fn() })
    render(
      <PluginMediaGallery
        manifest={{ media: [{ type: "image", src: "shots/a.png", caption: "A" }] }}
        pluginId="acme"
        pluginRoot="/plugins/acme"
      />
    )
    expect(register).toHaveBeenCalledWith(expect.objectContaining({ src: "blob:a", title: "A" }))
    const trigger = screen.getByTestId("plugin-media-open")
    expect(trigger.querySelector("img")).toHaveAttribute("referrerpolicy", "no-referrer")
    fireEvent.click(trigger)
    expect(open).toHaveBeenCalledWith("blob:a", trigger)
  })

  it("brings its own collection when no enclosing one exists", () => {
    provideCollection = false
    render(<PluginMediaGallery manifest={{ screenshots: ["https://x.dev/a.png"] }} />)
    expect(screen.getByTestId("own-collection")).toBeInTheDocument()
  })
})
