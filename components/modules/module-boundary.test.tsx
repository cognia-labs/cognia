import { render, screen } from "@testing-library/react"

const mockError = jest.fn()
jest.mock("@cognia/logging", () => ({
  loggers: { ui: { error: (...args: unknown[]) => mockError(...args) } },
}))

import { ModuleBoundary } from "./module-boundary"

function Boom(): never {
  throw new Error("boom")
}

beforeEach(() => {
  mockError.mockClear()
  jest.spyOn(console, "error").mockImplementation(() => {})
})

afterEach(() => {
  jest.restoreAllMocks()
})

describe("ModuleBoundary", () => {
  it("renders its children while they work", () => {
    render(
      <ModuleBoundary module="pet" part="slot:chat.footer">
        <span>hatch offer</span>
      </ModuleBoundary>
    )
    expect(screen.getByText("hatch offer")).toBeInTheDocument()
    expect(mockError).not.toHaveBeenCalled()
  })

  it("renders nothing in place of a failed contribution and keeps its siblings", () => {
    render(
      <div>
        <ModuleBoundary module="pet" part="slot:chat.footer">
          <Boom />
        </ModuleBoundary>
        <span>sibling</span>
      </div>
    )
    expect(screen.getByText("sibling")).toBeInTheDocument()
    expect(mockError).toHaveBeenCalledWith(
      "module pet slot:chat.footer failed",
      expect.objectContaining({ message: "boom" }),
      expect.objectContaining({ componentStack: expect.any(String) })
    )
  })
})
