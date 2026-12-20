/** @jest-environment jsdom */

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${Object.values(vars).join(",")}` : key,
}))

import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { COMPLETION_OVERRIDE_REASON_MAX } from "@/lib/issues/state-machine"
import { statusCategoryOf } from "@cognia/plugin-contract/types/issues/index"
import type { UnifiedIssueItem } from "@/types/issues/unified"
import { FULL_ISSUE_CAPABILITIES } from "@/types/issues/unified"
import { CompleteHeldIssueDialog } from "./complete-held-issue-dialog"

let seq = 0
function item(over: Partial<UnifiedIssueItem> = {}): UnifiedIssueItem {
  seq += 1
  return {
    unifiedId: `local:s${seq}`,
    kind: "local",
    sourceId: `s${seq}`,
    identifier: `MERC-${seq}`,
    title: `Issue ${seq}`,
    status: "in_review",
    statusCategory: statusCategoryOf("in_review"),
    priority: "none",
    labelIds: [],
    order: seq,
    createdAt: seq,
    updatedAt: seq,
    origin: { deepLinkHref: "/issues" },
    capabilities: FULL_ISSUE_CAPABILITIES,
    completionHold: { rootRunId: "root-1", profile: "code", since: 1 },
    ...over,
  }
}

beforeEach(() => {
  seq = 0
})

describe("CompleteHeldIssueDialog", () => {
  it("names the one issue it completes", () => {
    render(
      <CompleteHeldIssueDialog
        open
        onOpenChange={jest.fn()}
        items={[item()]}
        onConfirm={jest.fn()}
      />
    )
    expect(screen.getByText("completeHeld.titleOne:MERC-1")).toBeTruthy()
    expect(screen.getByText("completeHeld.body")).toBeTruthy()
  })

  it("counts a selection", () => {
    render(
      <CompleteHeldIssueDialog
        open
        onOpenChange={jest.fn()}
        items={[item(), item()]}
        onConfirm={jest.fn()}
      />
    )
    expect(screen.getByText("completeHeld.titleMany:2")).toBeTruthy()
  })

  it("hands the trimmed reason to the caller and closes once the write lands", async () => {
    const onConfirm = jest.fn(async () => undefined)
    const onOpenChange = jest.fn()
    render(
      <CompleteHeldIssueDialog
        open
        onOpenChange={onOpenChange}
        items={[item()]}
        onConfirm={onConfirm}
      />
    )
    fireEvent.change(screen.getByTestId("issue-complete-held-reason"), {
      target: { value: "  Verified by hand on staging  " },
    })
    fireEvent.click(screen.getByTestId("issue-complete-held-confirm"))
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
    expect(onConfirm).toHaveBeenCalledWith("Verified by hand on staging")
  })

  it("asks but does not require a reason", async () => {
    const onConfirm = jest.fn(async () => undefined)
    render(
      <CompleteHeldIssueDialog
        open
        onOpenChange={jest.fn()}
        items={[item()]}
        onConfirm={onConfirm}
      />
    )
    fireEvent.change(screen.getByTestId("issue-complete-held-reason"), {
      target: { value: "   " },
    })
    fireEvent.click(screen.getByTestId("issue-complete-held-confirm"))
    await waitFor(() => expect(onConfirm).toHaveBeenCalledWith(undefined))
  })

  it("caps the reason at the length the trail keeps", () => {
    render(
      <CompleteHeldIssueDialog
        open
        onOpenChange={jest.fn()}
        items={[item()]}
        onConfirm={jest.fn()}
      />
    )
    expect(screen.getByTestId("issue-complete-held-reason").getAttribute("maxlength")).toBe(
      String(COMPLETION_OVERRIDE_REASON_MAX)
    )
  })

  it("starts blank each time it opens", () => {
    const { rerender } = render(
      <CompleteHeldIssueDialog
        open
        onOpenChange={jest.fn()}
        items={[item()]}
        onConfirm={jest.fn()}
      />
    )
    fireEvent.change(screen.getByTestId("issue-complete-held-reason"), {
      target: { value: "stale" },
    })
    rerender(
      <CompleteHeldIssueDialog
        open={false}
        onOpenChange={jest.fn()}
        items={[item()]}
        onConfirm={jest.fn()}
      />
    )
    rerender(
      <CompleteHeldIssueDialog
        open
        onOpenChange={jest.fn()}
        items={[item()]}
        onConfirm={jest.fn()}
      />
    )
    expect((screen.getByTestId("issue-complete-held-reason") as HTMLTextAreaElement).value).toBe("")
  })
})
