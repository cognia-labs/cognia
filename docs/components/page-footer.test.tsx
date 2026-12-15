import { render, screen } from "@testing-library/react"
import { buildEditPath, buildFeedbackHref, PageFooter } from "./page-footer"

let mockLocale = "en"
jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => {
    const copy =
      mockLocale === "zh"
        ? jest.requireActual("../../i18n/messages/zh-CN/docsSite.json")
        : jest.requireActual("../../i18n/messages/en/docsSite.json")
    return copy.footer?.[key] ?? key
  },
}))
afterEach(() => {
  mockLocale = "en"
})

const SOURCE = "docs/content/docs/en/getting-started.mdx"
const SHARED_SOURCE = "docs/content/docs/plugin-dev/api-overview.mdx"

describe("buildEditPath", () => {
  it("links to the file fumadocs reported, not a reconstructed path", () => {
    expect(buildEditPath(SOURCE)).toBe(
      "https://github.com/cognia-labs/cognia/edit/master/docs/content/docs/en/getting-started.mdx"
    )
  })

  it("handles locale-shared pages, which have no language segment", () => {
    expect(buildEditPath(SHARED_SOURCE)).toContain(`/master/${SHARED_SOURCE}`)
  })
})

describe("PageFooter", () => {
  it("builds a prefilled GitHub issue for page feedback", () => {
    const href = buildFeedbackHref(["en", "getting-started"], SOURCE, false)
    expect(href).toContain("/issues/new?")
    expect(decodeURIComponent(href)).toContain("Needs improvement: en/getting-started")
  })

  it("points the feedback body at the real source file", () => {
    const href = buildFeedbackHref(["en", "plugin-dev", "api-overview"], SHARED_SOURCE, true)
    expect(decodeURIComponent(href)).toContain(`blob/master/${SHARED_SOURCE}`)
  })

  it("shows last-modified metadata only when supplied", () => {
    const { rerender } = render(
      <PageFooter
        slug={["en", "getting-started"]}
        sourcePath={SOURCE}
        lastModified="2026-07-22T10:00:00Z"
      />
    )
    expect(screen.getByText(/Last updated:/)).toBeInTheDocument()

    rerender(
      <PageFooter slug={["en", "getting-started"]} sourcePath={SOURCE} lastModified={null} />
    )
    expect(screen.queryByText(/Last updated:/)).not.toBeInTheDocument()
  })

  it("renders the last-modified date in a fixed zone and locale", () => {
    // 23:30 UTC is already the 23rd in Shanghai; the footer is prerendered, so
    // an ambient `toLocaleDateString()` made the markup depend on the builder.
    const previousTz = process.env.TZ
    process.env.TZ = "Asia/Shanghai"
    try {
      render(
        <PageFooter
          slug={["en", "getting-started"]}
          sourcePath={SOURCE}
          lastModified="2026-07-22T23:30:00Z"
        />
      )
    } finally {
      process.env.TZ = previousTz
    }

    expect(screen.getByRole("time")).toHaveAttribute("datetime", "2026-07-22T23:30:00Z")
    expect(screen.getByText("Jul 22, 2026")).toBeInTheDocument()
  })

  it("localizes the date for a Chinese page", () => {
    render(
      <PageFooter
        slug={["zh", "getting-started"]}
        sourcePath={SOURCE}
        lastModified="2026-07-22T10:00:00Z"
      />
    )

    expect(screen.getByText("2026年7月22日")).toBeInTheDocument()
  })

  it("still dates a locale-shared page, which has no language segment", () => {
    render(
      <PageFooter
        slug={["plugin-dev", "api-overview"]}
        sourcePath={SHARED_SOURCE}
        lastModified="2026-07-22T10:00:00Z"
      />
    )

    expect(screen.getByText("Jul 22, 2026")).toBeInTheDocument()
    expect(screen.queryByRole("link", { name: /中文版本|English version/ })).not.toBeInTheDocument()
  })

  it("hides the line for a timestamp that isn't a date rather than failing the build", () => {
    render(
      <PageFooter slug={["en", "getting-started"]} sourcePath={SOURCE} lastModified="HEAD~1" />
    )

    expect(screen.queryByText(/Last updated:/)).not.toBeInTheDocument()
  })

  it("links the edit action at the page source", () => {
    render(<PageFooter slug={["en", "getting-started"]} sourcePath={SOURCE} />)

    expect(screen.getByRole("link", { name: /Edit this page/ })).toHaveAttribute(
      "href",
      buildEditPath(SOURCE)
    )
  })

  it("links feedback to a prefilled issue in a new tab", () => {
    render(<PageFooter slug={["en", "getting-started"]} sourcePath={SOURCE} />)

    expect(screen.getByRole("link", { name: "Not helpful" })).toMatchObject({
      target: "_blank",
      rel: "noopener noreferrer",
    })
    expect(screen.getByRole("link", { name: "Not helpful" })).toHaveAttribute(
      "href",
      expect.stringContaining("/issues/new?")
    )
  })
})

it("uses resolved alternate URLs for index pages and hides missing translations", () => {
  const { rerender } = render(
    <PageFooter slug={["en"]} sourcePath={SOURCE} alternateHref="/zh/docs" />
  )
  expect(screen.getByRole("link", { name: "中文版本" })).toHaveAttribute("href", "/zh/docs")
  rerender(<PageFooter slug={["en", "orphan"]} sourcePath={SOURCE} />)
  expect(screen.queryByRole("link", { name: "中文版本" })).toBeNull()
})
it("translates footer actions and the date label together", () => {
  mockLocale = "zh"
  render(<PageFooter slug={["zh"]} sourcePath={SOURCE} lastModified="2026-01-01" />)
  expect(screen.getByText(/最后更新/)).toBeInTheDocument()
  expect(screen.getByRole("link", { name: /在 GitHub 上编辑/ })).toBeInTheDocument()
})
