import { fireEvent, render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { toast } from "sonner"

import { ItemHero, type ItemActions } from "./item-hero"
import type { UnifiedScheduledItem } from "@/types/scheduler/unified"

const mockHost = jest.fn(() => ({ target: "local" as "local" | "paired", setTarget: jest.fn() }))
const mockPush = jest.fn()
jest.mock("@/hooks/scheduler/use-scheduler-host-target", () => ({
  useSchedulerHostTarget: () => mockHost(),
}))
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: mockPush }) }))
jest.mock("sonner", () => ({ toast: { error: jest.fn() } }))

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

  it("links a disabled system mirror to the owner that confirms manual exceptions", async () => {
    const a = actions()
    const mirror = item({
      kind: "system",
      unifiedId: "system:sys-1",
      sourceId: "sys-1",
      status: "paused",
      capabilities: { runNow: false, pause: true, edit: false, delete: true },
    })
    const { rerender } = render(<ItemHero item={mirror} actions={a} />)
    expect(screen.queryByRole("button", { name: /run now/i })).toBeNull()
    expect(screen.getByRole("link", { name: "Open in source editor" })).toHaveAttribute(
      "href",
      "/scheduler?taskId=t1"
    )
    rerender(<ItemHero item={item({ status: "expired" })} actions={a} />)
    fireEvent.click(screen.getByRole("button", { name: /run now/i }))
    expect(await screen.findByRole("alertdialog")).toBeInTheDocument()
    expect(a.onRunNow).not.toHaveBeenCalled()
  })

  it("switches to the local host before opening a mirror's owner", () => {
    const a = actions()
    const setTarget = jest.fn()
    mockHost.mockReturnValueOnce({ target: "paired", setTarget })
    render(
      <ItemHero
        item={item({
          kind: "system",
          unifiedId: "system:sys-1",
          sourceId: "sys-1",
          capabilities: { runNow: false, pause: true, edit: false, delete: true },
        })}
        actions={a}
      />
    )
    fireEvent.click(screen.getByRole("button", { name: "View this device" }))
    expect(setTarget).toHaveBeenCalledWith("local")
    expect(mockPush).toHaveBeenCalledWith("/scheduler?taskId=t1")
    expect(setTarget.mock.invocationCallOrder[0]).toBeLessThan(mockPush.mock.invocationCallOrder[0])
    expect(a.onRunNow).not.toHaveBeenCalled()
  })

  it("shows any OS wake rounding before promotion", async () => {
    const user = userEvent.setup()
    const a = actions({ onPromote: jest.fn(), promotionAvailable: true, promotionRoundingMs: 900 })
    render(<ItemHero item={item()} actions={a} />)
    await user.click(screen.getByTestId("item-action-more"))
    const promote = await screen.findByRole("menuitem", { name: /Promote to system scheduler/ })
    expect(promote).toHaveTextContent("The OS wake will be 900 ms later than scheduled.")
    expect(a.onPromote).not.toHaveBeenCalled()
    await user.click(promote)
    expect(a.onPromote).toHaveBeenCalledTimes(1)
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

  it("T061 explains the active OS run instead of reporting an unsupported task", () => {
    render(
      <ItemHero
        item={item({
          kind: "system",
          origin: { deepLinkHref: "/scheduler?systemTaskId=sys-1" },
          capabilities: {
            runNow: false,
            runNowDisabledReason: "already-running",
            pause: true,
            edit: true,
            delete: true,
          },
        })}
        actions={actions()}
      />
    )
    const run = screen.getByRole("button", { name: /run now/i })
    expect(run).toBeDisabled()
    expect(run).toHaveAccessibleDescription("This task is already running.")
    expect(run).toHaveAttribute("title", "This task is already running.")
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

it("requires an explicit manual exception after expiry, scoped to the current item", async () => {
  const a = actions()
  const expired = item({
    status: "expired",
    nextRunAt: undefined,
    triggerSummary: { type: "once", remainingRuns: 0, endAtMs: 1 },
  })
  const { rerender } = render(<ItemHero item={expired} actions={a} />)
  fireEvent.click(screen.getByTestId("item-action-run"))
  expect(a.onRunNow).not.toHaveBeenCalled()
  const dialog = await screen.findByRole("alertdialog")
  expect(dialog).toHaveTextContent("Nightly build")
  expect(dialog).toHaveTextContent(/run limit/i)
  expect(dialog).toHaveTextContent(/deadline/i)
  expect(dialog).toHaveTextContent(/counts/i)
  rerender(<ItemHero item={item({ unifiedId: "app:t2", sourceId: "t2" })} actions={a} />)
  expect(screen.queryByRole("alertdialog")).toBeNull()
  rerender(<ItemHero item={expired} actions={a} />)
  fireEvent.click(screen.getByTestId("item-action-run"))
  fireEvent.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Run once" })
  )
  expect(a.onRunNow).toHaveBeenCalledTimes(1)
})

it.each([
  { type: "interval", remainingRuns: 0 },
  { type: "cron", endAtMs: 1 },
  { type: "once", runAtMs: 1 },
] as const)(
  "T130 checks a paused schedule's limits at click time for $type",
  async (triggerSummary) => {
    const a = actions()
    const paused = item({ status: "paused", triggerSummary })
    render(<ItemHero item={paused} actions={a} />)
    fireEvent.click(screen.getByRole("button", { name: "Run Now" }))
    expect(a.onRunNow).not.toHaveBeenCalled()
    const dialog = await screen.findByRole("alertdialog")
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }))
    expect(a.onRunNow).not.toHaveBeenCalled()
  }
)

it.each([
  { status: "paused" as const },
  { triggerSummary: { type: "cron" as const, remainingRuns: 0 } },
  { triggerSummary: { type: "cron" as const, endAtMs: Date.now() + 1000 } },
])("T066 hides a retained cursor that cannot run automatically for %j", (overrides) => {
  render(<ItemHero item={item(overrides)} actions={actions()} />)
  expect(screen.getByText("No schedule")).toBeInTheDocument()
})

it("T130 distinguishes a native one-shot from a counted application task", async () => {
  const a = actions()
  const native = item({
    kind: "system",
    unifiedId: "system:nightly",
    triggerSummary: { type: "once", runAtMs: 1 },
  })
  render(<ItemHero item={native} actions={a} />)
  fireEvent.click(screen.getByRole("button", { name: "Run Now" }))
  const dialog = await screen.findByRole("alertdialog")
  expect(dialog).toHaveTextContent("Task system:nightly.")
  expect(dialog).toHaveTextContent("This one-time schedule has ended.")
  expect(dialog).not.toHaveTextContent("counts toward the total")
  expect(dialog).toHaveTextContent("system scheduler")
  fireEvent.click(within(dialog).getByRole("button", { name: "Run once" }))
  expect(a.onRunNow).toHaveBeenCalledWith(native, { once: true, limit: false })
})

it("T130 asks for a new review when another limit is reached with the dialog open", async () => {
  const a = actions()
  const deadline = Date.now() + 60_000
  const now = jest.spyOn(Date, "now").mockReturnValue(deadline - 1)
  try {
    const limited = item({
      triggerSummary: { type: "cron", remainingRuns: 0, endAtMs: deadline },
    })
    render(<ItemHero item={limited} actions={a} />)
    fireEvent.click(screen.getByRole("button", { name: "Run Now" }))
    const dialog = await screen.findByRole("alertdialog")
    expect(dialog).not.toHaveTextContent("The deadline was")
    now.mockReturnValue(deadline)
    fireEvent.click(within(dialog).getByRole("button", { name: "Run once" }))
    expect(a.onRunNow).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith(
      "The task changed. Refresh the schedule and reopen the task."
    )
    fireEvent.click(screen.getByRole("button", { name: "Run Now" }))
    const current = await screen.findByRole("alertdialog")
    expect(current).toHaveTextContent("The deadline was")
    fireEvent.click(within(current).getByRole("button", { name: "Run once" }))
    expect(a.onRunNow).toHaveBeenCalledWith(limited, { limit: true, once: false, deadline })
  } finally {
    now.mockRestore()
  }
})

it("T130 keeps an unexpired paused task runnable without confirmation", () => {
  const a = actions()
  const paused = item({
    status: "paused",
    triggerSummary: { type: "interval", remainingRuns: 1, endAtMs: Date.now() + 60_000 },
  })
  render(<ItemHero item={paused} actions={a} />)
  fireEvent.click(screen.getByRole("button", { name: "Run Now" }))
  expect(a.onRunNow).toHaveBeenCalledWith(paused)
})

it.each([true, false])(
  "T130 evaluates the rescheduled one-shot at its replacement instant (ended=%s)",
  async (ended) => {
    const a = actions()
    const future = Date.now() + 60_000
    const current = item({
      triggerSummary: {
        type: "once",
        runAtMs: ended ? future : 1,
        nextRunOverrideMs: ended ? 1 : future,
      },
    })
    render(<ItemHero item={current} actions={a} />)
    fireEvent.click(screen.getByRole("button", { name: "Run Now" }))
    if (ended) {
      expect(await screen.findByRole("alertdialog")).toHaveTextContent("one-time")
      expect(a.onRunNow).not.toHaveBeenCalled()
    } else {
      expect(a.onRunNow).toHaveBeenCalledWith(current)
      expect(screen.queryByRole("alertdialog")).toBeNull()
    }
  }
)

it.each([
  { expectedCreatedAt: "2026-02-01T00:00:00.000Z" },
  { expectedDefinitionRevision: "replacement" },
  { expectedUpdatedAt: "2026-02-01T00:00:00.000Z" },
])("T130 dismisses a stale manual exception for the same ID after %j", async (change) => {
  const a = actions()
  const target = {
    expectedCreatedAt: "2026-01-01T00:00:00.000Z",
    expectedUpdatedAt: "2026-01-02T00:00:00.000Z",
    expectedDefinitionRevision: "first",
  }
  const expired = item({ status: "expired", actionTarget: target })
  const { rerender } = render(<ItemHero item={expired} actions={a} />)
  fireEvent.click(screen.getByRole("button", { name: "Run Now" }))
  await screen.findByRole("alertdialog")
  rerender(<ItemHero item={{ ...expired, actionTarget: { ...target } }} actions={a} />)
  expect(screen.getByRole("alertdialog")).toBeVisible()
  rerender(<ItemHero item={{ ...expired, actionTarget: { ...target, ...change } }} actions={a} />)
  expect(screen.queryByRole("alertdialog")).toBeNull()
  expect(a.onRunNow).not.toHaveBeenCalled()
})
