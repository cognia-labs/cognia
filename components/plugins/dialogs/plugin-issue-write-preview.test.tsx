import { render, screen } from "@testing-library/react"
import type { IssueWritePreview } from "@/lib/plugin/security/consent-broker"
import { PluginIssueWritePreview } from "./plugin-issue-write-preview"

const renderPreview = (write: Omit<IssueWritePreview, "kind">) =>
  render(<PluginIssueWritePreview write={{ kind: "issue-write", ...write }} />)

const valueOf = (label: string) => screen.getByText(label).nextElementSibling

describe("PluginIssueWritePreview", () => {
  it("lists every field in the words the board uses", () => {
    renderPreview({
      action: "create",
      target: "Apollo (APL)",
      fields: [
        { field: "title", value: "Crash" },
        { field: "status", value: "in_progress" },
        { field: "priority", value: "urgent" },
        { field: "triage", value: "pending" },
        { field: "dueDate", value: Date.UTC(2027, 0, 5) },
        { field: "estimate", value: 0 },
        { field: "labels", value: "bug" },
        { field: "labels", value: "ui" },
      ],
    })
    expect(valueOf("Project")).toHaveTextContent("Apollo (APL)")
    expect(valueOf("Title")).toHaveTextContent("Crash")
    expect(valueOf("Status")).toHaveTextContent("In Progress")
    expect(valueOf("Priority")).toHaveTextContent("Urgent")
    expect(valueOf("Triage")).toHaveTextContent("Waiting in triage")
    expect(valueOf("Due date")).toHaveTextContent("2027-01-05")
    expect(valueOf("Estimate")).toHaveTextContent("0")
    expect(screen.getAllByText("Labels")).toHaveLength(2)
  })

  it("shows long text as a passage with its line breaks, and says what is cleared", () => {
    renderPreview({
      action: "update",
      target: "APL-1 Crash",
      fields: [
        { field: "description", value: "First\nSecond" },
        { field: "cycle", value: null },
      ],
    })
    expect(valueOf("Issue")).toHaveTextContent("APL-1 Crash")
    const passage = screen.getByText(/First/)
    expect(passage.textContent).toBe("First\nSecond")
    expect(passage).toHaveClass("whitespace-pre-wrap", "wrap-anywhere")
    expect(valueOf("Cycle")).toHaveTextContent("Cleared")
  })

  it("shows a value it does not know as it was given", () => {
    renderPreview({
      action: "update",
      target: "APL-1 Crash",
      fields: [{ field: "status", value: "made-up" }],
    })
    expect(valueOf("Status")).toHaveTextContent("made-up")
  })
})
