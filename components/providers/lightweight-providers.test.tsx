import { renderToStaticMarkup } from "react-dom/server"
import { RuntimeThemeProvider } from "@/components/runtime/lightweight-route-shell"
import { LightweightProviders } from "./lightweight-providers"

let mockPathname = "/island"
jest.mock("next/navigation", () => ({ usePathname: () => mockPathname }))
jest.mock("@/components/providers/public-document-locale-gate", () => ({
  PublicDocumentLocaleGate: ({ children }: { children: React.ReactNode }) => (
    <div className="boot-locale">{children}</div>
  ),
}))

jest.mock("next-themes", () => ({
  ThemeProvider: ({ children, ...props }: { children: React.ReactNode }) => {
    expect(props).toEqual({
      attribute: "class",
      defaultTheme: "system",
      enableSystem: true,
      disableTransitionOnChange: true,
      scriptProps: { suppressHydrationWarning: true },
    })
    return <div className="theme">{children}</div>
  },
}))
jest.mock("@/components/providers/lightweight-locale-gate", () => ({
  LightweightLocaleGate: ({ children }: { children: React.ReactNode }) => (
    <div lang="zh">{children}</div>
  ),
}))
jest.mock("@/components/runtime/runtime-initializer-boundary", () => ({
  GlobalErrorCaptureInitializer: () => "capture",
  RuntimeInitializerBoundary: ({ children }: { children: React.ReactNode }) => children,
}))
jest.mock("@/components/providers/settings-hydrator", () => ({
  SettingsHydrator: () => "hydrate",
}))
jest.mock("@/components/providers/settings-sync-provider", () => ({
  SettingsSyncProvider: ({ children }: { children: React.ReactNode }) => (
    <div className="sync">{children}</div>
  ),
}))
let mockMessagesPending = false
jest.mock("@/components/providers/full-messages-gate", () => ({
  FullMessagesGate: ({
    children,
    fallback,
  }: {
    children: React.ReactNode
    fallback: React.ReactNode
  }) => {
    expect(fallback).toBeNull()
    return mockMessagesPending ? fallback : children
  },
}))
jest.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: React.ReactNode }) => (
    <div className="tips">{children}</div>
  ),
}))
jest.mock("@/components/error/settings-load-failed-banner", () => ({
  SettingsLoadFailedBanner: () => "banner",
}))
jest.mock("@/components/ui/sonner", () => ({
  Toaster: () => "toasts",
}))

function renderWindow(pending: boolean) {
  mockMessagesPending = pending
  return renderToStaticMarkup(
    <RuntimeThemeProvider>
      <LightweightProviders>
        <main>overlay</main>
      </LightweightProviders>
    </RuntimeThemeProvider>
  )
}

it("keeps error capture and settings hydration active while the overlay is transparent", () => {
  expect(renderWindow(true)).toBe(
    '<div class="theme"><div lang="zh">capturehydrate<div class="sync"></div></div></div>'
  )
})

it("renders the route, settings failure banner and toasts under the tooltip provider once ready", () => {
  expect(renderWindow(false)).toContain('<div class="tips"><main>overlay</main>bannertoasts</div>')
})

it.each(["/pet-overlay", "/pet-overlay.html", "/pet-card", "/pet-card/"])(
  "renders %s from its presentation bridge without opening the settings database",
  (path) => {
    mockPathname = path
    try {
      expect(renderWindow(true)).toContain('<div class="boot-locale">capture</div>')
      expect(renderWindow(false)).toContain(
        '<div class="boot-locale">capture<div class="tips"><main>overlay</main>toasts</div></div>'
      )
    } finally {
      mockPathname = "/island"
    }
  }
)
