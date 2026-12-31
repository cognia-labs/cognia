/**
 * @jest-environment jsdom
 */

import { render, screen } from "@testing-library/react"
import { loggers } from "@cognia/logging"

import {
  GlobalErrorCaptureInitializer,
  RuntimeInitializerBoundary,
} from "./runtime-initializer-boundary"

function Boom(): never {
  throw new Error("initializer exploded")
}

describe("RuntimeInitializerBoundary", () => {
  it("contains a crashing initializer without taking down sibling UI and logs the error", () => {
    const consoleSpy = jest.spyOn(console, "error").mockImplementation(() => {})
    const logSpy = jest.spyOn(loggers.app, "error").mockImplementation(() => {})
    try {
      render(
        <div>
          <RuntimeInitializerBoundary name="perf-hud">
            <Boom />
          </RuntimeInitializerBoundary>
          <main>app still alive</main>
        </div>
      )
      expect(screen.getByText("app still alive")).toBeInTheDocument()
      expect(logSpy).toHaveBeenCalledWith(
        'runtime initializer "perf-hud" crashed',
        expect.any(Error),
        expect.objectContaining({ initializer: "perf-hud" })
      )
    } finally {
      consoleSpy.mockRestore()
      logSpy.mockRestore()
    }
  })
})

it("tells whoever mounted it that it is gone", () => {
  const consoleSpy = jest.spyOn(console, "error").mockImplementation(() => {})
  const logSpy = jest.spyOn(loggers.app, "error").mockImplementation(() => {})
  const onFailed = jest.fn()
  render(
    <RuntimeInitializerBoundary name="call" onFailed={onFailed}>
      <Boom />
    </RuntimeInitializerBoundary>
  )
  expect(onFailed).toHaveBeenCalledTimes(1)
  consoleSpy.mockRestore()
  logSpy.mockRestore()
})

describe("GlobalErrorCaptureInitializer", () => {
  it("mounts without rendering DOM nodes and cleans up cleanly", () => {
    const { container, unmount } = render(<GlobalErrorCaptureInitializer />)
    expect(container).toBeEmptyDOMElement()
    expect(() => unmount()).not.toThrow()
  })
})
