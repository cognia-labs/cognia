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
jest.mock("@/components/providers/full-messages-gate", () => ({
  FullMessagesGate: ({
    children,
    fallback,
  }: {
    children: React.ReactNode
    fallback?: React.ReactNode
  }) => {
    mockOrder.push(`messages:${fallback === null ? "silent" : "visible"}`)
    return <>{children}</>
  },
}))

import { PublicFrame } from "./public-frame"

beforeEach(() => {
  mockThemeProps.length = 0
  mockOrder.length = 0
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
  // The boot locale first, then the route's catalog, with no loader painted
  // over a document whose scoped catalog arrives in one small chunk.
  expect(mockOrder).toEqual(["locale", "messages:silent"])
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
