/** @jest-environment jsdom */
import { render, screen } from "@testing-library/react"

const mockThemeProps: Array<Record<string, unknown>> = []
jest.mock("next-themes", () => ({
  ThemeProvider: ({ children, ...props }: { children: React.ReactNode }) => {
    mockThemeProps.push(props)
    return <>{children}</>
  },
}))
jest.mock("@/components/ui/sonner", () => ({
  Toaster: () => <div data-testid="toaster" />,
}))
// The locale gate and the catalog loader have their own suites; here they only
// need to let the document through, outermost first.
const mockOrder: string[] = []
jest.mock("@/components/providers/public-document-locale-gate", () => ({
  PublicDocumentLocaleGate: ({ children }: { children: React.ReactNode }) => {
    mockOrder.push("locale")
    return <>{children}</>
  },
}))
const mockMarkStartupReactReady = jest.fn()
jest.mock("@/lib/boot/startup-recovery", () => ({
  markStartupReactReady: () => mockMarkStartupReactReady(),
}))
let mockBlocked = false
const mockMessageScopes: Array<string | undefined> = []
jest.mock("@/components/providers/full-messages-gate", () => ({
  FullMessagesGate: ({
    children,
    fallback,
    scope,
  }: {
    children: React.ReactNode
    fallback?: React.ReactNode
    scope?: string
  }) => {
    mockOrder.push(`messages:${fallback === null ? "silent" : "visible"}`)
    mockMessageScopes.push(scope)
    if (mockBlocked) return null
    return <>{children}</>
  },
}))

import { PublicFrame } from "./public-frame"

beforeEach(() => {
  mockBlocked = false
  mockThemeProps.length = 0
  mockOrder.length = 0
  mockMessageScopes.length = 0
  mockMarkStartupReactReady.mockClear()
})

it("renders the document with the theme, its messages, tooltips and toasts", () => {
  render(
    <PublicFrame>
      <main>status</main>
    </PublicFrame>
  )
  expect(screen.getByRole("main")).toHaveTextContent("status")
  expect(screen.getByTestId("toaster")).toBeInTheDocument()
  // Same theme contract as the application runtime: the class on <html>, the
  // system preference by default.
  expect(mockThemeProps.at(-1)).toMatchObject({
    attribute: "class",
    defaultTheme: "system",
    enableSystem: true,
  })
  expect(mockOrder).toEqual(["locale", "messages:visible"])
  expect(mockMarkStartupReactReady).toHaveBeenCalledTimes(1)
})

it("forwards an explicit message scope to FullMessagesGate", () => {
  render(
    <PublicFrame scope="publicDocument">
      <main>404</main>
    </PublicFrame>
  )
  expect(mockMessageScopes).toEqual(["publicDocument"])
})

it("loads neither the application runtime nor an account gate", () => {
  const loaded: string[] = []
  jest.isolateModules(() => {
    jest.doMock("@/components/runtime/app-runtime", () => {
      loaded.push("runtime")
      return {}
    })
    jest.doMock("@/components/account/account-gate", () => {
      loaded.push("account")
      return {}
    })
    jest.requireActual("./public-frame")
  })
  // doMock outlives isolateModules; later tests need the real modules.
  jest.dontMock("@/components/runtime/app-runtime")
  jest.dontMock("@/components/account/account-gate")
  expect(loaded).toEqual([])
})

it("keeps recovery active while the catalog is pending", () => {
  mockBlocked = true
  render(<PublicFrame>pending</PublicFrame>)
  expect(mockOrder).toContain("messages:visible")
  expect(mockMarkStartupReactReady).not.toHaveBeenCalled()
})
