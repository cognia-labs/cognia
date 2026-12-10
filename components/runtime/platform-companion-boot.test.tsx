/**
 * @jest-environment jsdom
 */
import { render, screen } from "@testing-library/react"

let mockPlatform: "desktop" | "web" | "mobile" = "desktop"

jest.mock("@/hooks/use-platform", () => ({
  usePlatform: () => mockPlatform,
}))

jest.mock("@/components/providers/web-companion-boot-provider", () => ({
  WebCompanionBootProvider: () => <div data-testid="web-companion-boot" />,
}))

jest.mock("@/components/providers/companion-boot-provider", () => ({
  CompanionBootProvider: () => <div data-testid="mobile-companion-boot" />,
}))

jest.mock("@/components/providers/webdav-mobile-autosync-provider", () => ({
  WebDavMobileAutosyncProvider: () => <div data-testid="mobile-webdav-autosync" />,
}))

import { PlatformCompanionBoot } from "./platform-companion-boot"

describe("PlatformCompanionBoot", () => {
  it("renders nothing on desktop so web/mobile companion graphs stay unloaded", () => {
    mockPlatform = "desktop"
    const { container } = render(<PlatformCompanionBoot />)
    expect(container).toBeEmptyDOMElement()
  })

  it("mounts only WebCompanionBootProvider on web", async () => {
    mockPlatform = "web"
    render(<PlatformCompanionBoot />)
    expect(await screen.findByTestId("web-companion-boot")).toBeInTheDocument()
    expect(screen.queryByTestId("mobile-companion-boot")).not.toBeInTheDocument()
    expect(screen.queryByTestId("mobile-webdav-autosync")).not.toBeInTheDocument()
  })

  it("mounts mobile companion boot and WebDAV autosync on mobile", async () => {
    mockPlatform = "mobile"
    render(<PlatformCompanionBoot />)
    expect(await screen.findByTestId("mobile-companion-boot")).toBeInTheDocument()
    expect(await screen.findByTestId("mobile-webdav-autosync")).toBeInTheDocument()
    expect(screen.queryByTestId("web-companion-boot")).not.toBeInTheDocument()
  })
})
