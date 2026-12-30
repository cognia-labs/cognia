/** @jest-environment jsdom */

import { render, screen, fireEvent, waitFor, within } from "@testing-library/react"
import {
  bulkSelectionKey,
  SchedulerBulkToolbar,
  type SchedulerBulkToolbarProps,
} from "./scheduler-bulk-toolbar"
import type { ItemActionArgs, ScheduledItemSource } from "@/lib/scheduler/sources/types"
import { sameActionTarget } from "@/lib/scheduler/task-revision"
import { SchedulerApprovalCancelledError } from "@/lib/scheduler/errors"
import type { UnifiedScheduledItem } from "@/types/scheduler/unified"

const translateCalls: { key: string; values?: Record<string, unknown> }[] = []
jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) => {
    translateCalls.push({ key, values })
    return key
  },
  // The failure list is joined with `Intl.ListFormat`, which needs a locale.
  useLocale: () => "en",
}))

// Stub AlertDialog so we don't need its full Radix machinery.
jest.mock("@/components/ui/alert-dialog")

const toastErrorMock = jest.fn()
const toastSuccessMock = jest.fn()
jest.mock("sonner", () => ({
  toast: {
    error: (...a: unknown[]) => toastErrorMock(...a),
    success: (...a: unknown[]) => toastSuccessMock(...a),
  },
}))

function makeItem(overrides: Partial<UnifiedScheduledItem> = {}): UnifiedScheduledItem {
  return {
    unifiedId: "app:t-1",
    kind: "app",
    sourceId: "t-1",
    name: "T",
    status: "active",
    triggerSummary: { type: "cron", cron: "0 9 * * *" },
    origin: { deepLinkHref: "/scheduler" },
    capabilities: { runNow: true, pause: true, edit: true, delete: true },
    ...overrides,
  }
}

function fakeRegistry(
  calls: { action: string; kind: string; sourceId: string }[],
  overrides: Partial<ScheduledItemSource> = {}
) {
  return {
    register: jest.fn(),
    unregister: jest.fn(),
    getSource: jest.fn((kind: string) => ({
      pause: jest.fn(async (sourceId: string) => {
        calls.push({ action: "pause", kind, sourceId })
      }),
      resume: jest.fn(async (sourceId: string) => {
        calls.push({ action: "resume", kind, sourceId })
      }),
      delete: jest.fn(async (sourceId: string) => {
        calls.push({ action: "delete", kind, sourceId })
      }),
      ...overrides,
    })),
    listAllSources: jest.fn(),
    has: jest.fn(),
  } as unknown as ReturnType<
    typeof import("@/lib/scheduler/sources/registry").getSchedulerSourceRegistry
  >
}

describe("SchedulerBulkToolbar", () => {
  it("renders nothing when there is no selection", () => {
    const { container } = render(
      <SchedulerBulkToolbar selectedItems={[]} onClearSelection={() => {}} />
    )
    expect(container).toBeEmptyDOMElement()
  })

  it("renders the selection count and the three bulk actions", () => {
    render(
      <SchedulerBulkToolbar
        selectedItems={[makeItem({ unifiedId: "a:1" }), makeItem({ unifiedId: "a:2" })]}
        onClearSelection={() => {}}
      />
    )
    expect(screen.getByTestId("scheduler-bulk-toolbar")).toBeInTheDocument()
    expect(screen.getByTestId("bulk-count-value")).toHaveTextContent("2")
    expect(screen.getByTestId("bulk-pause")).toBeInTheDocument()
    expect(screen.getByTestId("bulk-resume")).toBeInTheDocument()
    expect(screen.getByTestId("bulk-delete")).toBeInTheDocument()
  })

  it("dispatches pause to each selected item's source and then clears the selection", async () => {
    const calls: { action: string; kind: string; sourceId: string }[] = []
    const onClear = jest.fn()
    render(
      <SchedulerBulkToolbar
        selectedItems={[
          makeItem({ unifiedId: "app:1", kind: "app", sourceId: "1" }),
          makeItem({ unifiedId: "workflow:2", kind: "workflow", sourceId: "2" }),
        ]}
        onClearSelection={onClear}
        registry={fakeRegistry(calls)}
      />
    )
    fireEvent.click(screen.getByTestId("bulk-pause"))
    await waitFor(() => expect(onClear).toHaveBeenCalled())
    expect(calls).toEqual([
      { action: "pause", kind: "app", sourceId: "1" },
      { action: "pause", kind: "workflow", sourceId: "2" },
    ])
  })

  it("skips items whose capabilities forbid the action", async () => {
    const calls: { action: string; kind: string; sourceId: string }[] = []
    render(
      <SchedulerBulkToolbar
        selectedItems={[
          makeItem({
            unifiedId: "connector:queue",
            kind: "connector",
            sourceId: "queue",
            capabilities: { runNow: false, pause: false, edit: false, delete: false },
          }),
          makeItem({ unifiedId: "app:1", kind: "app", sourceId: "1" }),
        ]}
        onClearSelection={() => {}}
        registry={fakeRegistry(calls)}
      />
    )
    fireEvent.click(screen.getByTestId("bulk-pause"))
    await waitFor(() => expect(calls).toEqual([{ action: "pause", kind: "app", sourceId: "1" }]))
  })

  it("delete is confirm-gated — the AlertDialog has to be acknowledged before dispatch", async () => {
    const calls: { action: string; kind: string; sourceId: string }[] = []
    render(
      <SchedulerBulkToolbar
        selectedItems={[makeItem({ unifiedId: "app:1", kind: "app", sourceId: "1" })]}
        onClearSelection={() => {}}
        registry={fakeRegistry(calls)}
      />
    )
    fireEvent.click(screen.getByTestId("bulk-delete"))
    expect(calls).toEqual([])
    fireEvent.click(screen.getByTestId("bulk-delete-confirm"))
    await waitFor(() => expect(calls).toEqual([{ action: "delete", kind: "app", sourceId: "1" }]))
  })

  it("freezes the shown targets and excludes hidden rows from deletion", async () => {
    const calls: { action: string; kind: string; sourceId: string }[] = []
    const props = {
      registry: fakeRegistry(calls),
      selectedItems: [
        makeItem({ name: "Visible", sourceId: "v", unifiedId: "app:v", projectId: "P1" }),
      ],
      hiddenItems: [makeItem({ name: "Outside filter", sourceId: "h", unifiedId: "app:h" })],
      host: "paired" as const,
      onClearSelection: jest.fn(),
    }
    const { rerender } = render(<SchedulerBulkToolbar {...props} />)
    fireEvent.click(screen.getByTestId("bulk-delete"))
    expect(screen.getByText(/Visible/)).toBeInTheDocument()
    expect(screen.getByText(/Outside filter/)).toBeInTheDocument()
    expect(screen.getAllByText(/host.remote/)).toHaveLength(2)
    rerender(
      <SchedulerBulkToolbar
        {...props}
        selectedItems={[
          ...props.selectedItems,
          makeItem({ name: "New", sourceId: "n", unifiedId: "app:n" }),
        ]}
      />
    )
    fireEvent.click(screen.getByTestId("bulk-delete-confirm"))
    await waitFor(() => expect(props.onClearSelection).toHaveBeenCalled())
    expect(calls).toEqual([{ action: "delete", kind: "app", sourceId: "v" }])
  })

  it("passes the selected count to the delete confirmation message", () => {
    translateCalls.length = 0
    render(
      <SchedulerBulkToolbar
        selectedItems={[
          makeItem({ unifiedId: "app:1", kind: "app", sourceId: "1" }),
          makeItem({ unifiedId: "app:2", kind: "app", sourceId: "2" }),
        ]}
        onClearSelection={() => {}}
        registry={fakeRegistry([])}
      />
    )
    fireEvent.click(screen.getByTestId("bulk-delete"))
    // Without the values argument the ICU `{n}` placeholder throws
    // FORMATTING_ERROR in production and falls back to the raw string.
    expect(translateCalls).toContainEqual({
      key: "bulkDeleteDescription",
      values: { n: 2 },
    })
  })

  it("fires onClearSelection from the clear button", () => {
    const onClear = jest.fn()
    render(
      <SchedulerBulkToolbar
        selectedItems={[makeItem({ unifiedId: "app:1" })]}
        onClearSelection={onClear}
      />
    )
    fireEvent.click(screen.getByTestId("bulk-clear"))
    expect(onClear).toHaveBeenCalled()
  })

  it("disables bulk pause/resume when no selected item supports pause", () => {
    render(
      <SchedulerBulkToolbar
        selectedItems={[
          makeItem({
            unifiedId: "connector:queue",
            capabilities: { runNow: false, pause: false, edit: false, delete: false },
          }),
        ]}
        onClearSelection={() => {}}
      />
    )
    expect(screen.getByTestId("bulk-pause")).toBeDisabled()
    expect(screen.getByTestId("bulk-resume")).toBeDisabled()
    expect(screen.getByTestId("bulk-delete")).toBeDisabled()
  })
})

describe("SchedulerBulkToolbar · selected task versions", () => {
  const target = {
    expectedCreatedAt: "2026-01-01T00:00:00.000Z",
    expectedUpdatedAt: "2026-01-02T00:00:00.000Z",
    expectedDefinitionRevision: "original",
  }
  const selected = makeItem({ projectId: "p1", actionTarget: target })
  const changed = (change: Partial<typeof target>) => ({
    ...selected,
    actionTarget: { ...target, ...change },
  })
  const recreated = changed({ expectedCreatedAt: "2026-01-02T00:00:00.000Z" })
  const edited = changed({ expectedDefinitionRevision: "edited" })
  const updated = changed({ expectedUpdatedAt: "2026-01-03T00:00:00.000Z" })

  it("keeps selection across run updates and binds it to the definition, project and host", () => {
    const key = bulkSelectionKey(selected, "paired")
    expect(bulkSelectionKey(updated, "paired")).toBe(key)
    expect(bulkSelectionKey(recreated, "paired")).not.toBe(key)
    expect(bulkSelectionKey(edited, "paired")).not.toBe(key)
    expect(bulkSelectionKey({ ...selected, projectId: "p2" }, "paired")).not.toBe(key)
    expect(bulkSelectionKey(selected, "local")).not.toBe(key)
  })

  it.each<[string, Partial<SchedulerBulkToolbarProps>]>([
    ["recreated", { selectedItems: [recreated] }],
    ["edited", { selectedItems: [edited] }],
    ["updated", { selectedItems: [updated] }],
    ["on a different host", { host: "paired" }],
    ["in a different project", { selectedItems: [{ ...selected, projectId: "p2" }] }],
    ["hidden", { selectedItems: [], hiddenItems: [selected] }],
    ["deselected", { selectedItems: [] }],
  ])("discards the delete confirmation when a row is %s", (_, change) => {
    const props = {
      selectedItems: [selected],
      onClearSelection: jest.fn(),
      registry: fakeRegistry([]),
    }
    const { rerender } = render(<SchedulerBulkToolbar {...props} />)
    fireEvent.click(screen.getByRole("button", { name: "delete" }))
    rerender(<SchedulerBulkToolbar {...props} selectedItems={[changed({})]} />)
    expect(screen.getByRole("alertdialog")).toBeInTheDocument()
    rerender(<SchedulerBulkToolbar {...props} {...change} />)
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    rerender(<SchedulerBulkToolbar {...props} />)
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(props.registry.getSource).not.toHaveBeenCalled()
  })

  it.each(["pause", "resume", "delete"] as const)(
    "pins each %s to its selected version when a later row is replaced mid-batch",
    async (action) => {
      const first = Promise.withResolvers<void>()
      const status = action === "resume" ? "paused" : "active"
      const next = makeItem({
        sourceId: "next",
        unifiedId: "app:next",
        name: "Next",
        status,
        actionTarget: { ...target, expectedDefinitionRevision: "next" },
      })
      let current = next
      const dispatch = jest.fn(async (...[sourceId, expected]: ItemActionArgs) => {
        if (sourceId === selected.sourceId) return first.promise
        if (expected && !sameActionTarget(expected, current.actionTarget)) throw new Error("stale")
      })
      const registry = fakeRegistry([], { [action]: dispatch })
      const onClearSelection = jest.fn()
      const toolbar = () => (
        <SchedulerBulkToolbar
          selectedItems={[{ ...selected, status }, current]}
          registry={registry}
          onClearSelection={onClearSelection}
        />
      )
      const { rerender } = render(toolbar())
      fireEvent.click(screen.getByRole("button", { name: action }))
      if (action === "delete") {
        fireEvent.click(
          within(screen.getByRole("alertdialog")).getByRole("button", { name: action })
        )
      }
      expect(dispatch).toHaveBeenCalledTimes(1)
      current = { ...next, actionTarget: { ...target, expectedDefinitionRevision: "replacement" } }
      rerender(toolbar())
      first.resolve()
      await waitFor(() => expect(onClearSelection).toHaveBeenCalledTimes(1))
      expect(dispatch.mock.calls).toEqual([
        [selected.sourceId, target],
        [next.sourceId, next.actionTarget],
      ])
      expect(toastErrorMock).toHaveBeenCalledWith("bulkPartialFailure", { description: "Next" })
    }
  )
})

describe("SchedulerBulkToolbar · failures are reported", () => {
  it("tells the user which items a bulk pause could not update", async () => {
    const registry = {
      register: jest.fn(),
      unregister: jest.fn(),
      listAllSources: jest.fn(() => []),
      getSource: jest.fn(() => ({
        pause: jest.fn(async (sourceId: string) => {
          if (sourceId === "bad") throw new Error("host unreachable")
        }),
        resume: jest.fn(),
        delete: jest.fn(),
      })),
    } as never

    render(
      <SchedulerBulkToolbar
        selectedItems={[
          makeItem({ unifiedId: "app:ok", sourceId: "ok", name: "Good" }),
          makeItem({ unifiedId: "app:bad", sourceId: "bad", name: "Bad" }),
        ]}
        onClearSelection={jest.fn()}
        registry={registry}
      />
    )

    fireEvent.click(screen.getByTestId("bulk-pause"))
    // Before this the catch was empty and the selection just cleared, so a
    // pause that never happened looked identical to one that did.
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalled())
    expect(toastErrorMock.mock.calls[0][0]).toBe("bulkPartialFailure")
    expect(toastErrorMock.mock.calls[0][1]).toEqual(expect.objectContaining({ description: "Bad" }))
  })
})

describe("SchedulerBulkToolbar · only what the action changes", () => {
  beforeEach(() => {
    toastSuccessMock.mockClear()
    toastErrorMock.mockClear()
  })

  it("stops a batch on declined Host approval and reports only attempted operations", async () => {
    const remove = jest.fn(async (id: string) => {
      if (id === "timeout") throw new DOMException("Request timed out", "AbortError")
      if (id === "declined") throw new SchedulerApprovalCancelledError()
    })
    const onClearSelection = jest.fn()
    translateCalls.length = 0
    render(
      <SchedulerBulkToolbar
        host="paired"
        selectedItems={["deleted", "timeout", "declined", "next"].map((id) =>
          makeItem({ sourceId: id, unifiedId: `app:${id}`, name: id })
        )}
        registry={fakeRegistry([], { delete: remove })}
        onClearSelection={onClearSelection}
      />
    )
    fireEvent.click(screen.getByRole("button", { name: "delete" }))
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "delete" }))
    await waitFor(() => expect(onClearSelection).toHaveBeenCalledTimes(1))
    expect(remove.mock.calls.map(([id]) => id)).toEqual(["deleted", "timeout", "declined"])
    expect(toastSuccessMock).toHaveBeenCalledWith("bulkDone.delete")
    expect(translateCalls).toContainEqual({ key: "bulkDone.delete", values: { count: 1 } })
    expect(toastErrorMock).toHaveBeenCalledWith("bulkPartialFailure", { description: "timeout" })
  })

  it("offers Resume only when something selected is paused, and Pause only when something is active", () => {
    const { rerender } = render(
      <SchedulerBulkToolbar
        selectedItems={[makeItem({ unifiedId: "app:1", status: "active" })]}
        onClearSelection={() => {}}
      />
    )
    expect(screen.getByTestId("bulk-pause")).toBeEnabled()
    expect(screen.getByTestId("bulk-resume")).toBeDisabled()
    rerender(
      <SchedulerBulkToolbar
        selectedItems={[makeItem({ unifiedId: "app:1", status: "paused" })]}
        onClearSelection={() => {}}
      />
    )
    expect(screen.getByTestId("bulk-pause")).toBeDisabled()
    expect(screen.getByTestId("bulk-resume")).toBeEnabled()
  })

  it("pauses only the active items and says how many it changed", async () => {
    const calls: { action: string; kind: string; sourceId: string }[] = []
    const onClear = jest.fn()
    render(
      <SchedulerBulkToolbar
        selectedItems={[
          makeItem({ unifiedId: "app:1", sourceId: "1", status: "active" }),
          makeItem({ unifiedId: "app:2", sourceId: "2", status: "paused" }),
        ]}
        onClearSelection={onClear}
        registry={fakeRegistry(calls)}
      />
    )
    fireEvent.click(screen.getByTestId("bulk-pause"))
    await waitFor(() => expect(onClear).toHaveBeenCalled())
    expect(calls).toEqual([{ action: "pause", kind: "app", sourceId: "1" }])
    expect(toastSuccessMock).toHaveBeenCalledWith("bulkDone.pause")
    expect(translateCalls).toContainEqual({ key: "bulkDone.pause", values: { count: 1 } })
  })

  it("passes the count to the delete confirmation through the message, not a string replace", () => {
    translateCalls.length = 0
    render(
      <SchedulerBulkToolbar
        selectedItems={[makeItem({ unifiedId: "app:1" }), makeItem({ unifiedId: "app:2" })]}
        onClearSelection={() => {}}
      />
    )
    expect(translateCalls).toContainEqual({ key: "bulkDeleteDescription", values: { n: 2 } })
  })
})

it("ties bulk system selection to the reviewed registration", () => {
  const row = makeItem({ kind: "system", unifiedId: "system:t-1", systemTarget: "first" })
  expect(bulkSelectionKey(row, "local")).not.toEqual(
    bulkSelectionKey({ ...row, systemTarget: "second" }, "local")
  )
})
