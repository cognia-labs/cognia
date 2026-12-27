/** @jest-environment jsdom */

import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { IntegrationEventRow } from "@/lib/db/integration-types"
import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { FailedEventDeliveries } from "./failed-event-deliveries"

const mockRetry = jest.fn()
jest.mock("@/lib/integrations/events", () => ({
  retryIntegrationEvent: (id: string) => mockRetry(id),
}))
jest.mock("@/lib/bot/installed-bot", () => ({
  resolveInstalledBot: async ({ definitionId }: { definitionId: string }) =>
    definitionId === "acme:triage" ? { definition: { name: "Triage bot" } } : null,
}))

const DONE = { status: "complete" as const }

function failedEvent(over: Partial<IntegrationEventRow> = {}): IntegrationEventRow {
  return {
    schemaVersion: 1,
    id: "event",
    eventId: "remote-event",
    pluginId: "example",
    integrationId: "example",
    accountId: "account",
    deliveryId: "delivery",
    eventType: "issue.updated",
    resource: { kind: "repository", id: "acme/web" },
    occurredAt: "2026-08-01T00:00:00.000Z",
    receivedAt: "2026-08-01T00:00:00.000Z",
    payload: {},
    projectionState: "deadletter",
    projectionDueAt: Date.UTC(2026, 8, 1),
    projectionAttempts: 5,
    projectionSteps: { lifecycle: DONE, workflow: DONE, bots: DONE, issues: DONE, inbox: DONE },
    ...over,
  }
}

function renderSection(canRetry = true) {
  return render(
    <FailedEventDeliveries
      accounts={[{ id: "account", label: "Work account" } as never]}
      canRetry={canRetry}
      eventLabel={(event) => `label:${event.eventType}`}
      inboxViewLabel={(_event, viewId) => `view:${viewId}`}
    />
  )
}

describe("FailedEventDeliveries", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })
  beforeEach(async () => {
    await restoreDb()
    mockRetry.mockReset()
  })

  it("renders nothing while every event was delivered", async () => {
    await getDb().integrationEvents.add(failedEvent({ projectionState: "complete" }))
    const { container } = renderSection()
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    expect(container).toBeEmptyDOMElement()
  })

  it("names each target that is still owed the event, why, and until when", async () => {
    await getDb().workflows.bulkAdd([
      { id: "wf-owed", name: "Triage" },
      { id: "wf-done", name: "Notify" },
    ] as never)
    await getDb().botInstallations.bulkAdd([
      { id: "bot-1", definitionId: "acme:triage" },
      { id: "bot-2", definitionId: "acme:switched-off" },
    ] as never)
    await getDb().integrationEvents.add(
      failedEvent({
        projectionSteps: {
          lifecycle: DONE,
          workflow: {
            status: "pending",
            targets: [
              { workflowId: "wf-done", nodeId: "n", status: "admitted", runId: "run" },
              { workflowId: "wf-owed", nodeId: "n", status: "failed", errorCode: "queue-full" },
              { workflowId: "wf-removed", nodeId: "n", status: "failed" },
            ],
          },
          bots: {
            status: "pending",
            errorCode: "bot_not_ready",
            retryInstallationIds: ["bot-1", "bot-2"],
          },
          issues: { status: "pending", errorCode: "projection_failed" },
          inbox: {
            status: "pending",
            errorCode: "plugin_unavailable",
            targets: [{ subscriptionId: "s", projectionId: "threads", status: "pending" }],
          },
        },
      })
    )
    renderSection()
    const item = (await screen.findByText(/label:issue\.updated · acme\/web/)).closest("li")!
    expect(within(item).getByText(/Work account/)).toBeInTheDocument()
    expect(within(item).getByText(/Can be retried until/)).toHaveTextContent(
      new Date(Date.UTC(2026, 8, 1)).toLocaleString()
    )
    expect(
      within(item)
        .getAllByRole("listitem")
        .map((row) => row.textContent)
    ).toEqual([
      "Workflow “Triage”: the delivery failed (queue-full)",
      "Workflow “wf-removed”: the delivery failed",
      "Bot “Triage bot”: its plugin has not started",
      "Bot “acme:switched-off”: its plugin has not started",
      "Issue board: the delivery failed",
      "Inbox, view:threads: the integration's plugin was missing for 7 days",
    ])
  })

  it("retries one event and says how that ended", async () => {
    await getDb().integrationEvents.bulkAdd([
      failedEvent(),
      failedEvent({ id: "other", eventType: "issue.closed", projectionDueAt: 1 }),
    ])
    mockRetry.mockImplementation(async (id: string) => {
      await getDb().integrationEvents.update(id, { projectionState: "complete" })
      return "complete"
    })
    renderSection()
    await userEvent.click((await screen.findAllByRole("button", { name: "Retry" }))[0])
    expect(mockRetry).toHaveBeenCalledWith("event")
    expect(await screen.findByRole("status")).toHaveTextContent("The event was delivered.")
    await waitFor(() => expect(screen.queryByText(/label:issue\.updated/)).not.toBeInTheDocument())
    expect(screen.getByText(/label:issue\.closed/)).toBeInTheDocument()
  })

  it.each([
    ["pending", "Not everything was delivered yet. Cognia tries again by itself."],
    [
      "waiting",
      "The event waits: its account is paused, or the integration's plugin is not running.",
    ],
    [undefined, "The event is no longer stored."],
    [new Error("boom"), "Couldn't retry the event."],
  ])("explains a retry that ended as %s", async (result, message) => {
    await getDb().integrationEvents.add(failedEvent())
    if (result instanceof Error) mockRetry.mockRejectedValue(result)
    else mockRetry.mockResolvedValue(result)
    renderSection()
    await userEvent.click(await screen.findByRole("button", { name: "Retry" }))
    expect(await screen.findByRole("status")).toHaveTextContent(message)
  })

  it("offers no retry where integrations do not run", async () => {
    await getDb().integrationEvents.add(failedEvent())
    renderSection(false)
    await screen.findByText(/label:issue\.updated/)
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument()
  })

  it("shows a page at a time", async () => {
    await getDb().integrationEvents.bulkAdd(
      Array.from({ length: 25 }, (_unused, index) =>
        failedEvent({ id: `event-${index}`, projectionDueAt: index })
      )
    )
    renderSection()
    await waitFor(() => expect(screen.getAllByText(/label:/)).toHaveLength(20))
    await userEvent.click(screen.getByRole("button", { name: "Show more" }))
    await waitFor(() => expect(screen.getAllByText(/label:/)).toHaveLength(25))
    expect(screen.queryByRole("button", { name: "Show more" })).not.toBeInTheDocument()
  })
})
