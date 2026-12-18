/**
 * @jest-environment jsdom
 */

import { fireEvent, render, screen } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${JSON.stringify(vars)}` : key,
}))

const openExternal = jest.fn(async (_url: string) => undefined)
jest.mock("@/lib/tauri/opener", () => ({
  openExternal: (url: string) => openExternal(url),
}))

import { PluginMediaError } from "@/lib/plugin/bridge/plugin-media"
import { MediaErrorNotice, RemoteMediaPlaceholder, mediaHost } from "./plugin-media-parts"

describe("mediaHost", () => {
  it("prints the host of a URL and the input when it does not parse", () => {
    expect(mediaHost("https://cdn.example.com/a.png")).toBe("cdn.example.com")
    expect(mediaHost("not a url")).toBe("not a url")
  })
})

describe("RemoteMediaPlaceholder", () => {
  it("names the host it did not contact and loads only when asked", () => {
    const onLoad = jest.fn()
    render(<RemoteMediaPlaceholder src="https://cdn.example.com/a.png" onLoad={onLoad} />)
    expect(screen.getByTestId("plugin-media-remote")).toHaveTextContent(
      'body:{"host":"cdn.example.com"}'
    )
    expect(onLoad).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId("plugin-media-load-once"))
    expect(onLoad).toHaveBeenCalledTimes(1)
  })

  it("opens the media in the browser instead of loading it", () => {
    render(<RemoteMediaPlaceholder src="https://cdn.example.com/a.mp4" onLoad={jest.fn()} />)
    fireEvent.click(screen.getByTestId("plugin-media-open-external"))
    expect(openExternal).toHaveBeenCalledWith("https://cdn.example.com/a.mp4")
  })

  it("says it is loading and blocks a second request", () => {
    render(<RemoteMediaPlaceholder src="https://x.dev/a.png" onLoad={jest.fn()} loading />)
    const button = screen.getByTestId("plugin-media-load-once")
    expect(button).toBeDisabled()
    expect(button).toHaveTextContent("loading")
  })
})

describe("MediaErrorNotice", () => {
  it("explains the host's refusal by its code", () => {
    render(<MediaErrorNotice error={new PluginMediaError("svg_active_content", "nope")} />)
    const notice = screen.getByTestId("plugin-media-error")
    expect(notice).toHaveAttribute("data-error-code", "svg_active_content")
    expect(notice).toHaveTextContent("codes.svg_active_content")
  })

  it("falls back to a generic reason without an error", () => {
    render(<MediaErrorNotice />)
    expect(screen.getByTestId("plugin-media-error")).toHaveAttribute("data-error-code", "unknown")
  })

  it("offers a retry for transient failures only", () => {
    const onRetry = jest.fn()
    const { rerender } = render(
      <MediaErrorNotice error={new PluginMediaError("timeout", "slow")} onRetry={onRetry} />
    )
    fireEvent.click(screen.getByTestId("plugin-media-retry"))
    expect(onRetry).toHaveBeenCalledTimes(1)

    rerender(
      <MediaErrorNotice error={new PluginMediaError("unsupported_media", "x")} onRetry={onRetry} />
    )
    expect(screen.queryByTestId("plugin-media-retry")).toBeNull()
  })
})
