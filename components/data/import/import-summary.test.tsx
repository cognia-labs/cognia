import { render, screen } from "@testing-library/react"
import { ImportSummary } from "./import-summary"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) => {
    if (values?.count !== undefined) return `${key}:${values.count}`
    if (!values) return key
    return `${key}(${Object.entries(values)
      .map(([k, v]) => `${k}=${String(v)}`)
      .join(",")})`
  },
}))

it("reports the profile ids whose portable retrieval keys were restored", () => {
  render(
    <ImportSummary
      summary={{
        added: {},
        overwritten: {},
        skipped: {},
        builtInsSkipped: {},
        restoredRetrievalKeyProfiles: ["chat-shared", "memory-shared"],
      }}
    />
  )

  expect(screen.getByText(/summaryRetrievalKeys:2/)).toBeInTheDocument()
  expect(screen.getByText(/chat-shared, memory-shared/)).toBeInTheDocument()
})

it("wraps unbroken imported profile identifiers without removing their content", () => {
  const id = "LongProfile".repeat(40)
  const { container } = render(
    <ImportSummary
      summary={{
        added: {},
        overwritten: {},
        skipped: {},
        builtInsSkipped: {},
        restoredRetrievalKeyProfiles: [id],
      }}
    />
  )
  expect(container.firstChild).toHaveClass("[overflow-wrap:anywhere]")
  expect(screen.getByText(new RegExp(id))).toBeInTheDocument()
})

describe("the heading", () => {
  const base = { added: { skills: 1 }, overwritten: {}, skipped: {}, builtInsSkipped: {} }

  it.each([
    ["everything is in place", base, "summary"],
    [
      "a store could not be written",
      {
        ...base,
        localStorage: { written: [], skipped: [], errors: [{ key: "k", error: "quota" }] },
      },
      "summaryIncomplete",
    ],
    [
      "a pet file is missing",
      { ...base, missingPetAssets: [{ kind: "live2d", id: "m", reason: "absent" }] },
      "summaryIncomplete",
    ],
  ])("when %s", (_when, summary, heading) => {
    render(<ImportSummary summary={summary as never} />)
    expect(screen.getByText(heading)).toBeInTheDocument()
  })
})

describe("missing pet appearance assets", () => {
  const base = { added: {}, overwritten: {}, skipped: {}, builtInsSkipped: {} }

  it("names each asset the device still lacks, why, and where to import it again", () => {
    render(
      <ImportSummary
        summary={{
          ...base,
          missingPetAssets: [
            {
              kind: "live2d",
              id: "m1",
              name: "Hiyori",
              path: "tex/0.png",
              reason: "bytes-incomplete",
            },
            { kind: "spritePack", id: "pack-a", reason: "not-in-backup" },
            { kind: "mediaPack", id: "media-b", name: "Rain", reason: "invalid" },
          ],
        }}
      />
    )
    const row = screen.getByTestId("import-summary-pet-missing")
    expect(row).toHaveTextContent("summaryPetMissing:3")
    const items = row.querySelectorAll("li")
    expect(items).toHaveLength(3)
    expect(items[0]).toHaveTextContent("summaryPetMissingKind.live2d:")
    expect(items[0]).toHaveTextContent("Hiyori (tex/0.png)")
    expect(items[0]).toHaveTextContent("summaryPetMissingReason.bytes-incomplete")
    // No display name: the id stands in rather than a blank.
    expect(items[1]).toHaveTextContent("pack-a")
    expect(items[1]).toHaveTextContent("summaryPetMissingReason.not-in-backup")
    expect(items[2]).toHaveTextContent("summaryPetMissingReason.invalid")
    expect(screen.getByRole("link", { name: "summaryPetMissingOpen" })).toHaveAttribute(
      "href",
      "/settings?section=pet&petPane=appearance"
    )
  })

  it("shows nothing when every asset arrived", () => {
    render(<ImportSummary summary={{ ...base, missingPetAssets: [] }} />)
    expect(screen.queryByTestId("import-summary-pet-missing")).not.toBeInTheDocument()
  })
})
