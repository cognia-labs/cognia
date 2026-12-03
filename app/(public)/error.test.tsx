/** @jest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react"

jest.mock("@/components/error/error-page", () => ({
  ErrorPage: ({
    variant,
    error,
    reset,
  }: {
    variant: string
    error?: Error
    reset?: () => void
  }) => (
    <button type="button" data-testid="error-page" onClick={reset}>
      {variant}:{error?.message}
    </button>
  ),
}))

import PublicRouteError from "./error"

it("shows a public document's failure with a working retry", () => {
  const reset = jest.fn()
  render(<PublicRouteError error={new Error("boom")} reset={reset} />)
  expect(screen.getByTestId("error-page")).toHaveTextContent("error:boom")
  fireEvent.click(screen.getByTestId("error-page"))
  expect(reset).toHaveBeenCalledTimes(1)
})
