/** @jest-environment jsdom */
import { render, screen } from "@testing-library/react"

jest.mock("@/components/error/error-page", () => ({
  ErrorPage: ({ variant }: { variant: string }) => <p data-testid="error-page">{variant}</p>,
}))

import AppNotFound from "./not-found"

it("renders the not-found page inside the running app", () => {
  render(<AppNotFound />)
  expect(screen.getByTestId("error-page")).toHaveTextContent("not-found")
})
