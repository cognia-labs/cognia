import { fireEvent, render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import { ItemHero, type ItemActions } from "./item-hero"
import type { UnifiedScheduledItem } from "@/types/scheduler/unified"

function item(overrides: Partial<UnifiedScheduledItem> = {}): UnifiedScheduledItem {
  return {
    unifiedId: "app:t1",
    kind: "app",
    sourceId: "t1",
    name: "Nightly build",
    description: "Builds main every night",
    status: "active",
    triggerSummary: { type: "cron", cron: "0 2 * * *" },
    nextRunAt: Date.now() + 3_600_000,
    origin: { deepLinkHref: "/scheduler?taskId=t1" },
    capabilities: { runNow: true, pause: true, edit: true, delete: true },
    ...overrides,
  }
}

function actions(overrides: Partial<ItemActions> = {}): ItemActions {
  return {
    onRunNow: jest.fn(),
    onPause: jest.fn(),
    onResume: jest.fn(),
    onDelete: jest.fn(),
    ...overrides,
  }
}

describe("ItemHero", () => {
  it("names the item and dispatches the primary actions", async () => {
    const user = userEvent.setup()
    const a = actions({ onEdit: jest.fn() })
    render(<ItemHero item={item()} actions={a} />)
    expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent("Nightly build")
    expect(screen.getByText("Builds main every night")).toBeInTheDocument()
    expect(screen.getByTestId("item-hero-next-run")).toHaveTextContent(/next/)
    fireEvent.click(screen.getByTestId("item-action-run"))
    fireEvent.click(screen.getByTestId("item-action-pause"))
    fireEvent.click(screen.getByTestId("item-action-edit"))
    expect(a.onRunNow).toHaveBeenCalled()
    expect(a.onPause).toHaveBeenCalled()
    expect(a.onEdit).toHaveBeenCalled()
    // Delete waits behind ⋯ as a destructive item, not a red word beside Edit.
    expect(
      within(screen.getByTestId("item-hero-actions")).queryByText("Delete")
    ).not.toBeInTheDocument()
    await user.click(screen.getByTestId("item-action-more"))
    const remove = await screen.findByTestId("item-action-delete")
    expect(remove).toHaveAttribute("data-variant", "destructive")
    await user.click(remove)
    expect(a.onDelete).toHaveBeenCalled()
  })

  it("keeps the status badge beside the name and the verbs on the title row", () => {
    render(<ItemHero item={item()} actions={actions({ onEdit: jest.fn() })} />)
    const heading = screen.getByRole("heading", { level: 2 })
    expect(heading).not.toHaveClass("flex-1")
    const actionsRow = screen.getByTestId("item-hero-actions")
    // Name block and verbs share one wrapping row.
    expect(actionsRow.parentElement).toContainElement(heading)
  })

  it("says where a placeholder runs, links there, and offers nothing to do here", () => {
    render(
      <ItemHero
        item={item({
          owner: {
            kind: "remote-host",
            hostId: "h1",
            hostLabel: "Mac mini",
            remoteItemId: "t1",
            operationId: "op",
            movedAt: 1,
          },
          capabilities: { runNow: false, pause: false, edit: false, delete: false },
        })}
        actions={actions({ onEdit: jest.fn() })}
      />
    )
    expect(screen.getByTestId("runs-on-host-badge").getAttribute("href")).toContain(
      "deviceSection=always-on"
    )
    expect(screen.getByTestId("item-action-run")).toBeDisabled()
    expect(screen.getByTestId("item-action-pause")).toBeDisabled()
  })

  it("offers Resume on a paused item and waits while a run is in flight", () => {
    const a = actions()
    render(<ItemHero item={item({ status: "paused" })} actions={a} busy />)
    fireEvent.click(screen.getByTestId("item-action-resume"))
    expect(a.onResume).toHaveBeenCalled()
    expect(screen.getByTestId("item-action-run")).toBeDisabled()
  })

  it("disables a control with a reason rather than hiding it", async () => {
    const user = userEvent.setup()
    render(
      <ItemHero
        item={item({
          kind: "connector",
          capabilities: { runNow: false, pause: false, edit: false, delete: false },
        })}
        actions={actions()}
      />
    )
    expect(screen.getByTestId("item-action-run")).toBeDisabled()
    expect(screen.getByTestId("item-action-run")).toHaveAttribute(
      "title",
      "This kind cannot be run on demand"
    )
    expect(screen.getByTestId("item-action-pause")).toBeDisabled()
    expect(screen.getByTestId("item-action-edit-disabled")).toBeDisabled()
    await user.click(screen.getByTestId("item-action-more"))
    expect(await screen.findByTestId("item-action-delete")).toHaveAttribute("data-disabled")
  })

  it("points at the source editor when the item is editable but not here", () => {
    render(
      <ItemHero
        item={item({ kind: "backup", origin: { deepLinkHref: "/settings?section=data" } })}
        actions={actions()}
      />
    )
    expect(screen.getByTestId("item-action-edit-elsewhere")).toHaveAttribute(
      "href",
      "/settings?section=data"
    )
  })

  it("puts the app-only verbs behind the overflow menu", async () => {
    const user = userEvent.setup()
    const a = actions({
      onDuplicate: jest.fn(),
      onSkipNextOccurrence: jest.fn(),
      onRescheduleNextOccurrence: jest.fn(),
      onBackfill: jest.fn(),
      onOpenDependencyGraph: jest.fn(),
      onPromote: jest.fn(),
      promotionAvailable: false,
      promotionUnavailableReason: "not here",
    })
    render(<ItemHero item={item()} actions={a} />)
    await user.click(screen.getByTestId("item-action-more"))
    await user.click(await screen.findByTestId("item-action-skip-next"))
    expect(a.onSkipNextOccurrence).toHaveBeenCalled()
    await user.click(screen.getByTestId("item-action-more"))
    await user.click(await screen.findByTestId("item-action-reschedule-next"))
    expect(a.onRescheduleNextOccurrence).toHaveBeenCalled()
    await user.click(screen.getByTestId("item-action-more"))
    await user.click(await screen.findByTestId("item-action-duplicate"))
    expect(a.onDuplicate).toHaveBeenCalled()
    await user.click(screen.getByTestId("item-action-more"))
    expect(await screen.findByTestId("item-action-promote")).toHaveAttribute(
      "aria-disabled",
      "true"
    )
    expect(screen.getByTestId("item-action-backfill")).toBeInTheDocument()
    expect(screen.getByTestId("item-action-dependencies")).toBeInTheDocument()
  })

  it("offers Remove promotion when the task is promoted", async () => {
    const user = userEvent.setup()
    const a = actions({ onPromote: jest.fn(), onUnpromote: jest.fn(), promoted: true })
    render(<ItemHero item={item()} actions={a} />)
    await user.click(screen.getByTestId("item-action-more"))
    await user.click(await screen.findByTestId("item-action-unpromote"))
    expect(a.onUnpromote).toHaveBeenCalled()
    expect(screen.queryByTestId("item-action-promote")).not.toBeInTheDocument()
  })
})

describe("ItemHero · feedback while an action is in flight", () => {
  it("shows Run now as starting and holds every other action", async () => {
    const user = userEvent.setup()
    render(
      <ItemHero item={item()} actions={actions({ onEdit: jest.fn() })} pendingAction="starting" />
    )
    const run = screen.getByTestId("item-action-run")
    expect(run).toBeDisabled()
    expect(run).toHaveAttribute("aria-busy", "true")
    expect(run).toHaveTextContent("Starting…")
    expect(screen.getByTestId("item-action-pause")).toBeDisabled()
    await user.click(screen.getByTestId("item-action-more"))
    expect(await screen.findByTestId("item-action-delete")).toHaveAttribute("data-disabled")
  })

  it("marks the pause toggle busy while it is being answered", () => {
    render(<ItemHero item={item()} actions={actions()} pendingAction="pausing" />)
    expect(screen.getByTestId("item-action-pause")).toHaveAttribute("aria-busy", "true")
    expect(screen.getByTestId("item-action-run")).toBeDisabled()
  })

  it("offers a way back to the overview only when the page gives one", () => {
    const onBack = jest.fn()
    const { rerender } = render(<ItemHero item={item()} actions={actions()} onBack={onBack} />)
    fireEvent.click(screen.getByTestId("item-hero-back"))
    expect(onBack).toHaveBeenCalled()
    rerender(<ItemHero item={item()} actions={actions()} />)
    expect(screen.queryByTestId("item-hero-back")).not.toBeInTheDocument()
  })

  it("points a disabled control at its reason, not only a hover title", async () => {
    const user = userEvent.setup()
    render(
      <ItemHero
        item={item({ capabilities: { runNow: false, pause: true, edit: true, delete: false } })}
        actions={actions()}
      />
    )
    const run = screen.getByTestId("item-action-run")
    const describedBy = run.getAttribute("aria-describedby")
    expect(describedBy).toBeTruthy()
    expect(document.getElementById(describedBy!)).toHaveTextContent(run.getAttribute("title")!)
    expect(screen.getByTestId("item-action-pause")).not.toHaveAttribute("aria-describedby")
    await user.click(screen.getByTestId("item-action-more"))
    expect(await screen.findByTestId("item-action-delete")).toHaveAttribute("aria-describedby")
  })

  it("keeps Edit named while its word hides on a phone", () => {
    render(<ItemHero item={item()} actions={actions({ onEdit: jest.fn() })} />)
    const edit = screen.getByTestId("item-action-edit")
    expect(edit).toHaveAccessibleName("Edit")
    expect(edit.querySelector("span")).toHaveClass("hidden", "sm:inline")
    // Run and Pause keep their words at every width.
    expect(screen.getByTestId("item-action-run").querySelector(".hidden")).toBeNull()
  })
})
