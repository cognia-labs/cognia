/** @jest-environment jsdom */
import { render, screen } from "@testing-library/react"

let mockNative = { tauri: false, capacitor: false }
jest.mock("@/lib/platform/detect", () => ({
  isTauri: () => mockNative.tauri,
  isCapacitor: () => mockNative.capacitor,
}))
jest.mock("@/components/error/error-page", () => ({
  ErrorPage: ({ variant }: { variant: string }) => <p data-testid="error-page">{variant}</p>,
}))
jest.mock("./(public)/public-frame", () => ({
  PublicFrame: ({ children, scope }: { children: React.ReactNode; scope?: string }) => (
    <div data-testid="public-frame" data-scope={scope ?? ""}>
      {children}
    </div>
  ),
}))
const mockAppFrameLoads = jest.fn()
jest.mock("./(app)/app-frame", () => {
  mockAppFrameLoads()
  return {
    AppFrame: ({ children }: { children: React.ReactNode }) => (
      <div data-testid="app-frame">{children}</div>
    ),
  }
})

import NotFound from "./not-found"

beforeEach(() => {
  mockNative = { tauri: false, capacitor: false }
})

it("is a public document on the web, with no application loaded", () => {
  render(<NotFound />)
  expect(screen.getByTestId("public-frame")).toContainElement(screen.getByTestId("error-page"))
  expect(screen.getByTestId("public-frame")).toHaveAttribute("data-scope", "publicDocument")
  expect(screen.getByTestId("error-page")).toHaveTextContent("not-found")
  expect(screen.queryByTestId("app-frame")).toBeNull()
  expect(mockAppFrameLoads).not.toHaveBeenCalled()
})

it.each([
  ["Tauri", { tauri: true, capacitor: false }],
  ["Capacitor", { tauri: false, capacitor: true }],
])("loads the application frame around it inside %s", async (_shell, native) => {
  mockNative = native
  render(<NotFound />)
  const frame = await screen.findByTestId("app-frame")
  expect(frame).toContainElement(screen.getByTestId("error-page"))
  expect(screen.queryByTestId("public-frame")).toBeNull()
})
