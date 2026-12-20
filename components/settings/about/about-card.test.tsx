/**
 * @jest-environment jsdom
 */
import { render, screen } from "@testing-library/react"
import { TagIcon } from "lucide-react"

import { AboutCard } from "./about-card"

describe("<AboutCard />", () => {
  it("renders the title and children under the given testid", () => {
    render(
      <AboutCard icon={TagIcon} title="Version" testid="c">
        <p>body</p>
      </AboutCard>
    )
    const card = screen.getByTestId("c")
    expect(card).toHaveTextContent("Version")
    expect(card).toHaveTextContent("body")
  })

  it("renders the action slot when provided", () => {
    render(
      <AboutCard icon={TagIcon} title="Version" testid="c" action={<span>act</span>}>
        body
      </AboutCard>
    )
    expect(screen.getByTestId("c")).toHaveTextContent("act")
  })

  // About Bento cards opt out of `[data-settings-panel]` flattening (G12) so
  // the header rail and body keep matching padding and elevated rounded chrome.
  it("keeps the bento card padding and chrome over the shared settings-panel defaults (G12)", () => {
    render(
      <AboutCard icon={TagIcon} title="Version" testid="c">
        body
      </AboutCard>
    )
    const card = screen.getByTestId("c")
    expect(card).toHaveAttribute("data-about-bento-card")
    expect(card.className).toContain("[[data-settings-panel]_&]:py-0")
    expect(card.className).toContain("[[data-settings-panel]_&]:gap-0")
    expect(card.className).toContain("[[data-settings-panel]_&]:rounded-xl")
    expect(card.className).toContain("[[data-settings-panel]_&]:last:border-b")
    expect(card.className).toContain("[[data-settings-panel]_&]:hover:border-foreground/15")
    expect(card.className).not.toContain("--surface-bg:var(--card)")

    const header = screen.getByTestId("c-header")
    expect(header.className).toContain("[.border-b]:pb-3")
    expect(header.className).not.toContain("[.border-b]:pb-6")
    expect(header.className).toContain("[[data-settings-panel]_&]:px-4")
    expect(header.className).not.toContain("[[data-settings-panel]_&]:px-0")

    const content = card.querySelector('[data-slot="card-content"]')
    expect(content?.className).toContain("[[data-settings-panel]_&]:px-4")
    expect(content?.className).not.toContain("[[data-settings-panel]_&]:px-0")
  })

  it("omits the action slot by default", () => {
    render(
      <AboutCard icon={TagIcon} title="Version" testid="c">
        body
      </AboutCard>
    )
    expect(screen.queryByText("act")).toBeNull()
  })

  it("merges the card and content class overrides", () => {
    render(
      <AboutCard
        icon={TagIcon}
        title="Version"
        testid="c"
        className="xl:col-span-2"
        contentClassName="grid"
      >
        body
      </AboutCard>
    )
    const card = screen.getByTestId("c")
    expect(card).toHaveClass("xl:col-span-2")
    expect(card.querySelector('[data-slot="card-content"]')).toHaveClass("grid")
  })
})
