import { fireEvent, render, screen } from "@testing-library/react"

import { GITHUB_RATE_LIMIT_MESSAGE } from "@/lib/plugin/package/github-source"
import { PluginSourceFailures } from "./plugin-source-failures"

const handlers = { onRetry: jest.fn(), onManage: jest.fn() }

beforeEach(() => jest.clearAllMocks())

describe("PluginSourceFailures", () => {
  it("shows nothing while every source answers", () => {
    const { container } = render(
      <PluginSourceFailures errors={[]} retrying={false} {...handlers} />
    )
    expect(container).toBeEmptyDOMElement()
  })

  it("names each source with its reason, worded when the reason is known", () => {
    render(
      <PluginSourceFailures
        errors={[
          { repoRef: "acme/busy", message: GITHUB_RATE_LIMIT_MESSAGE },
          { repoRef: "acme/down", message: "GitHub API 500 for marketplace.json" },
        ]}
        retrying={false}
        {...handlers}
      />
    )
    const items = screen.getAllByRole("listitem").map((item) => item.textContent)
    expect(items).toEqual([
      "acme/busy: GitHub's hourly request limit for this network is used up. Try again within the hour.",
      "acme/down: GitHub API 500 for marketplace.json",
    ])
  })

  it("offers retry and source management, and holds retry while one runs", () => {
    const errors = [{ repoRef: "acme/down", message: "offline" }]
    const { rerender } = render(
      <PluginSourceFailures errors={errors} retrying={false} {...handlers} />
    )
    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    fireEvent.click(screen.getByRole("button", { name: "GitHub sources" }))
    expect(handlers.onRetry).toHaveBeenCalledTimes(1)
    expect(handlers.onManage).toHaveBeenCalledTimes(1)

    rerender(<PluginSourceFailures errors={errors} retrying {...handlers} />)
    expect(screen.getByRole("button", { name: "Retry" })).toBeDisabled()
  })
})
