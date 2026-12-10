/** @jest-environment jsdom */

import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}))

jest.mock("@/lib/task-workspace/client", () => ({
  getTaskResourceSummary: jest.fn(),
  listTaskResourceEvents: jest.fn(),
}))

import { getTaskResourceSummary, listTaskResourceEvents } from "@/lib/task-workspace/client"
import type { ResourceEvent, TaskResourceSummary } from "@/lib/task-workspace/types"
import { selectOption } from "@/lib/testing/select-option"

import { LedgerActivityView, mergeLedgerEvents } from "./ledger-activity-view"

const listEventsMock = jest.mocked(listTaskResourceEvents)
const getSummaryMock = jest.mocked(getTaskResourceSummary)

function makeEvent(eventId: string, over: Partial<ResourceEvent> = {}): ResourceEvent {
  return {
    eventId,
    taskId: "task-1",
    runId: "run-1",
    seq: 1,
    observedAt: 1_700_000_000_000,
    kind: "modified",
    path: "src/app.ts",
    oldPath: null,
    captureClass: "source",
    origin: "agent",
    agentId: "agent-1",
    evidence: "tool",
    toolCallId: null,
    mediaType: "text/typescript",
    size: 42,
    resourceKind: "file",
    sensitive: false,
    provisional: false,
    overflow: false,
    resyncRequired: false,
    reconciled: false,
    ...over,
  }
}

function makeSummary(runId: string, over: Partial<TaskResourceSummary> = {}): TaskResourceSummary {
  return {
    runId,
    counts: {
      created: 1,
      modified: 1,
      deleted: 0,
      renamed: 0,
      source: 2,
      generated: 0,
    },
    eventCount: 2,
    overflowCount: 0,
    completeness: "complete",
    ...over,
  }
}

describe("mergeLedgerEvents", () => {
  it("merges events from multiple runs oldest first with seq tie-breaking and filters cleanly", () => {
    const e1 = makeEvent("e1", {
      runId: "r1",
      seq: 2,
      observedAt: 200,
      origin: "agent",
      kind: "created",
    })
    const e2 = makeEvent("e2", {
      runId: "r2",
      seq: 1,
      observedAt: 200,
      origin: "user",
      kind: "modified",
    })
    const e3 = makeEvent("e3", {
      runId: "r1",
      seq: 3,
      observedAt: 100,
      origin: "agent",
      kind: "deleted",
      captureClass: "generated",
    })

    const runs = [
      { runId: "r1", events: [e1, e3], summary: null },
      { runId: "r2", events: [e2], summary: null },
    ]

    expect(
      mergeLedgerEvents(runs, { origin: "all", kind: "all", captureClass: "all" }, null).map(
        (e) => e.eventId
      )
    ).toEqual(["e3", "e2", "e1"])

    expect(
      mergeLedgerEvents(runs, { origin: "user", kind: "all", captureClass: "all" }, null).map(
        (e) => e.eventId
      )
    ).toEqual(["e2"])

    expect(
      mergeLedgerEvents(
        runs,
        { origin: "all", kind: "deleted", captureClass: "generated" },
        null
      ).map((e) => e.eventId)
    ).toEqual(["e3"])

    expect(
      mergeLedgerEvents(runs, { origin: "all", kind: "all", captureClass: "all" }, 150).map(
        (e) => e.eventId
      )
    ).toEqual(["e2", "e1"])
  })
})

describe("LedgerActivityView", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    listEventsMock.mockResolvedValue({ items: [] })
    getSummaryMock.mockResolvedValue(
      makeSummary("run-1", {
        eventCount: 0,
        counts: { created: 0, modified: 0, deleted: 0, renamed: 0, source: 0, generated: 0 },
      })
    )
  })

  it("loads and renders merged events, aggregated summary counts, and overflow notice", async () => {
    const e1 = makeEvent("e1", {
      runId: "r1",
      seq: 1,
      observedAt: 1_700_000_001_000,
      path: "src/a.ts",
      kind: "created",
      origin: "agent",
      evidence: "tool",
    })
    const e2 = makeEvent("e2", {
      runId: "r2",
      seq: 2,
      observedAt: 1_700_000_002_000,
      path: null,
      kind: "resync",
      origin: "unknown",
      captureClass: "generated",
      evidence: "reconcile",
    })

    listEventsMock.mockImplementation(async (runId) => ({
      items: runId === "r1" ? [e1] : [e2],
    }))
    getSummaryMock.mockImplementation(async (runId) =>
      runId === "r1"
        ? makeSummary("r1", {
            eventCount: 1,
            counts: { created: 1, modified: 0, deleted: 0, renamed: 0, source: 1, generated: 0 },
            overflowCount: 0,
            completeness: "complete",
          })
        : makeSummary("r2", {
            eventCount: 3,
            counts: { created: 0, modified: 1, deleted: 0, renamed: 0, source: 1, generated: 2 },
            overflowCount: 4,
            completeness: "reconciled",
          })
    )

    render(<LedgerActivityView runIds={["r1", "r2"]} layout="desktop" />)
    expect(screen.getByLabelText("loading")).toBeInTheDocument()

    await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(2))
    const items = screen.getAllByRole("listitem")
    expect(items[0]).toHaveTextContent("#1")
    expect(items[0]).toHaveTextContent("src/a.ts")
    expect(items[0]).toHaveTextContent("source · agent · tool")
    expect(items[1]).toHaveTextContent("#2")
    // Null path falls back to the localized event kind.
    expect(items[1]).toHaveTextContent("resync")
    expect(items[1]).toHaveTextContent("generated · unknown · reconcile")

    expect(screen.getByText('eventCount:{"count":4}')).toBeInTheDocument()
    expect(screen.getByText('sourceEventCount:{"count":2}')).toBeInTheDocument()
    expect(screen.getByText('generatedEventCount:{"count":2}')).toBeInTheDocument()
    expect(screen.getByText("reconciled")).toBeInTheDocument()
    expect(screen.getByText('overflowCount:{"count":4}')).toBeInTheDocument()
  })

  it("renders empty state when no events exist and ignores failed summary fetch", async () => {
    listEventsMock.mockResolvedValue({ items: [] })
    getSummaryMock.mockRejectedValue(new Error("summary unavailable"))

    render(<LedgerActivityView runIds={["r1"]} layout="mobile" />)

    await waitFor(() => expect(screen.getByText("timelineEmpty")).toBeInTheDocument())
    expect(screen.queryByRole("alert")).toBeNull()
    expect(screen.queryByText(/eventCount/)).toBeNull()
  })

  it("filters events interactively by origin, kind, capture class, and time window", async () => {
    const now = 1_700_000_500_000
    const nowSpy = jest.spyOn(Date, "now").mockReturnValue(now)
    try {
      listEventsMock.mockResolvedValue({
        items: [
          makeEvent("recent-agent-src", {
            seq: 1,
            observedAt: now - 60_000,
            path: "src/recent.ts",
            origin: "agent",
            kind: "created",
            captureClass: "source",
          }),
          makeEvent("old-user-gen", {
            seq: 2,
            observedAt: now - 2 * 60 * 60_000,
            path: "dist/bundle.js",
            origin: "user",
            kind: "modified",
            captureClass: "generated",
          }),
        ],
      })

      render(<LedgerActivityView runIds={["r1"]} layout="desktop" />)
      await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(2))

      await selectOption(screen.getByRole("combobox", { name: "originFilter" }), "user")
      expect(screen.getAllByRole("listitem")).toHaveLength(1)
      expect(screen.getByText("dist/bundle.js")).toBeInTheDocument()

      await selectOption(screen.getByRole("combobox", { name: "originFilter" }), "all")
      await selectOption(screen.getByRole("combobox", { name: "statusFilter" }), "created")
      expect(screen.getAllByRole("listitem")).toHaveLength(1)
      expect(screen.getByText("src/recent.ts")).toBeInTheDocument()

      await selectOption(screen.getByRole("combobox", { name: "statusFilter" }), "all")
      await selectOption(screen.getByRole("combobox", { name: "captureFilter" }), "generated")
      expect(screen.getAllByRole("listitem")).toHaveLength(1)
      expect(screen.getByText("dist/bundle.js")).toBeInTheDocument()

      // Combining generated + last 5 minutes excludes the 2h-old event -> empty state.
      await selectOption(screen.getByRole("combobox", { name: "timeFilter" }), "5m")
      expect(screen.getByText("timelineEmpty")).toBeInTheDocument()

      // Reset captureFilter to all -> only the 1m-old event remains.
      await selectOption(screen.getByRole("combobox", { name: "captureFilter" }), "all")
      expect(screen.getAllByRole("listitem")).toHaveLength(1)
      expect(screen.getByText("src/recent.ts")).toBeInTheDocument()
    } finally {
      nowSpy.mockRestore()
    }
  })

  it("loads additional pages when nextPageToken is present", async () => {
    const user = userEvent.setup()
    listEventsMock
      .mockResolvedValueOnce({
        items: [makeEvent("e1", { seq: 1, observedAt: 100, path: "a.ts" })],
        nextPageToken: "page-2",
      })
      .mockResolvedValueOnce({
        items: [makeEvent("e2", { seq: 2, observedAt: 200, path: "b.ts" })],
      })

    render(<LedgerActivityView runIds={["r1"]} layout="desktop" />)
    await waitFor(() => expect(screen.getByText("a.ts")).toBeInTheDocument())

    const loadMoreBtn = screen.getByRole("button", { name: "loadMoreEvents" })
    await user.click(loadMoreBtn)

    await waitFor(() => expect(screen.getByText("b.ts")).toBeInTheDocument())
    expect(listEventsMock).toHaveBeenLastCalledWith("r1", {
      pageSize: 1000,
      pageToken: "page-2",
    })
    expect(screen.queryByRole("button", { name: "loadMoreEvents" })).toBeNull()
  })

  it("shows an error alert without a stuck spinner and clears stale error on source switch (Extra UI 1, F07)", async () => {
    const originA = { kind: "remote" as const, hostId: "host-a" }
    listEventsMock
      .mockRejectedValueOnce(new Error("events stream unavailable"))
      .mockResolvedValueOnce({
        items: [makeEvent("e-ok", { seq: 1, observedAt: 100, path: "ok.ts" })],
      })

    const { rerender } = render(
      <LedgerActivityView runIds={["r1"]} layout="desktop" origin={originA} />
    )

    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent("events stream unavailable")
    )
    expect(listEventsMock).toHaveBeenCalledWith("r1", { pageSize: 1000 }, originA)
    expect(screen.queryByLabelText("loading")).not.toBeInTheDocument()

    rerender(<LedgerActivityView runIds={["r2"]} layout="desktop" />)
    await waitFor(() => expect(screen.getByText("ok.ts")).toBeInTheDocument())
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("ignores a late loadMore response from a previously selected run (A12)", async () => {
    const user = userEvent.setup()
    let resolveStalePage!: (page: { items: ResourceEvent[] }) => void
    listEventsMock
      .mockResolvedValueOnce({
        items: [makeEvent("e1", { seq: 1, observedAt: 100, path: "old.ts" })],
        nextPageToken: "page-2",
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveStalePage = resolve
          })
      )
      .mockResolvedValueOnce({
        items: [makeEvent("e-new", { seq: 1, observedAt: 300, path: "new.ts" })],
      })

    const { rerender } = render(<LedgerActivityView runIds={["run-old"]} layout="desktop" />)
    await waitFor(() => expect(screen.getByText("old.ts")).toBeInTheDocument())

    await user.click(screen.getByRole("button", { name: "loadMoreEvents" }))
    rerender(<LedgerActivityView runIds={["run-new"]} layout="desktop" />)
    await waitFor(() => expect(screen.getByText("new.ts")).toBeInTheDocument())

    // Stale page from run-old resolves late -> must NOT overwrite run-new!
    resolveStalePage({
      items: [makeEvent("e-stale", { seq: 2, observedAt: 200, path: "stale.ts" })],
    })
    await waitFor(() => expect(screen.getByText("new.ts")).toBeInTheDocument())
    expect(screen.queryByText("stale.ts")).not.toBeInTheDocument()
    expect(screen.queryByLabelText("loading")).not.toBeInTheDocument()
  })
})
