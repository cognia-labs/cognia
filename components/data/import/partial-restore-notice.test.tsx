import { render, screen } from "@testing-library/react"
import { PartialRestoreNotice } from "./partial-restore-notice"

jest.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))

it("says how to finish the restore and lists what is already written", () => {
  render(
    <PartialRestoreNotice
      summary={{
        added: { skills: 2 },
        overwritten: {},
        skipped: {},
        builtInsSkipped: {},
      }}
    />
  )
  expect(screen.getByText("partialRestoreWarning")).toBeInTheDocument()
  expect(screen.getByText("skills=2")).toBeInTheDocument()
  // A failed restore never carries the heading of a complete one.
  expect(screen.getByText("summaryIncomplete")).toBeInTheDocument()
  expect(screen.queryByText("summary")).not.toBeInTheDocument()
})
