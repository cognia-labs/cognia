import { render, screen } from "@testing-library/react"

jest.mock("@/components/ui/loading-states", () => ({
  PageLoading: (props: {
    variant?: string
    milestone?: string
    allowReload?: boolean
    title?: string
    description?: string
  }) => (
    <div
      data-testid="page-loading"
      data-variant={props.variant}
      data-milestone={props.milestone}
      data-allow-reload={String(props.allowReload)}
    >
      {props.title} — {props.description}
    </div>
  ),
}))

import { RouteBodyLoading } from "./route-body-loading"

describe("RouteBodyLoading", () => {
  it("is the boot screen's workspace step with the page copy, like app/loading.tsx", () => {
    render(<RouteBodyLoading />)
    const loading = screen.getByTestId("page-loading")
    expect(loading).toHaveAttribute("data-variant", "workspace")
    expect(loading).toHaveAttribute("data-milestone", "workspace")
    expect(loading).toHaveAttribute("data-allow-reload", "true")
    expect(loading).toHaveTextContent("Preparing your workspace")
  })
})
