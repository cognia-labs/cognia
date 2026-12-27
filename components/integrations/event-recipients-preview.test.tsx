/** @jest-environment jsdom */

import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { IntegrationEventRow } from "@/lib/db/integration-types"
import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import type { IntegrationEventTargets } from "@/lib/integrations/event-targets"
import { getNativeSelect, selectOption } from "@/lib/testing/select-option"
import { EventRecipientsPreview } from "./event-recipients-preview"

const mockResolve = jest.fn()
jest.mock("@/lib/integrations/event-targets", () => ({
  integrationEventEnvelope: ({ eventId, ...row }: IntegrationEventRow) => ({ ...row, id: eventId }),
  resolveIntegrationEventTargets: (event: unknown) => mockResolve(event),
}))
jest.mock("./event-target-names", () => ({
  loadEventTargetNames: async ({
    workflows,
    bots,
  }: {
    workflows: Iterable<string>
    bots: Iterable<string>
  }) => new Map([...workflows, ...bots].map((id) => [id, `name:${id}`])),
}))

function storedEvent(over: Partial<IntegrationEventRow> = {}): IntegrationEventRow {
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
    projectionState: "complete",
    ...over,
  } as IntegrationEventRow
}

function targets(over: Partial<IntegrationEventTargets> = {}): IntegrationEventTargets {
  return {
    workflow: { targets: [], refused: [] },
    bots: { deliveries: [], unresolved: [], retryable: [], recipients: [] } as never,
    issues: { refreshes: false },
    inbox: { targets: [], refused: [] },
    ...over,
  }
}

const trigger = (workflowId: string) => ({ workflowId, nodeId: "n", params: {} })
const recipients = (...rows: { installationId: string; reason?: string }[]) =>
  ({ recipients: rows }) as never

function renderSection(accounts = [{ id: "account", label: "Work account" }]) {
  return render(
    <EventRecipientsPreview
      accounts={accounts as never}
      eventLabel={(event) => `label:${event.eventType}`}
      inboxViewLabel={(_event, viewId) => `view:${viewId}`}
    />
  )
}

const picker = () => screen.findByLabelText("Received event")
const linesUnder = (heading: string) => {
  const title = screen.queryByRole("heading", { name: heading })
  if (!title) return []
  return within(title.parentElement!)
    .getAllByRole("listitem")
    .map((item) => item.textContent)
}

describe("EventRecipientsPreview", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })
  beforeEach(async () => {
    await restoreDb()
    mockResolve.mockReset().mockResolvedValue(targets())
  })

  it("explains itself before the first event, and shows nothing without an account", async () => {
    const { unmount } = renderSection()
    expect(await screen.findByText(/No event has arrived yet/)).toBeInTheDocument()
    unmount()
    const { container } = renderSection([])
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    expect(container).toBeEmptyDOMElement()
  })

  it("lists the latest events, newest first, and asks about none by itself", async () => {
    await getDb().integrationEvents.bulkAdd([
      storedEvent({ id: "old", receivedAt: "2026-08-01T00:00:00.000Z" }),
      storedEvent({
        id: "new",
        receivedAt: "2026-08-02T00:00:00.000Z",
        eventType: "issue.closed",
        resource: { kind: "repository", id: "1", name: "acme/named" },
      }),
    ])
    renderSection()
    const options = Array.from(getNativeSelect(await picker()).options).map((o) => o.value)
    expect(options).toEqual(["", "new", "old"])
    const label = getNativeSelect(await picker()).options[1].label
    expect(label).toContain("label:issue.closed · acme/named · Work account · ")
    expect(mockResolve).not.toHaveBeenCalled()
  })

  it("names who gets the event, once each, and why the others do not", async () => {
    await getDb().integrationEvents.add(storedEvent())
    mockResolve.mockResolvedValue(
      targets({
        workflow: {
          targets: [trigger("wf-twice"), trigger("wf-twice"), trigger("wf-once")],
          refused: [
            { trigger: trigger("wf-once"), mismatch: { code: "different", field: "resourceId" } },
            { trigger: trigger("wf-type"), mismatch: { code: "not-listed", field: "eventTypes" } },
            { trigger: trigger("wf-odd"), mismatch: { code: "absent", field: "somethingNew" } },
          ],
        },
        bots: recipients(
          { installationId: "bot-takes" },
          { installationId: "bot-takes", reason: "disarmed" },
          { installationId: "bot-off", reason: "not_ready" },
          { installationId: "bot-input", reason: "input:unbound" },
          { installationId: "bot-branch", reason: "condition:branch" },
          { installationId: "bot-path", reason: "condition:match:payload.event.type" }
        ),
        issues: { refreshes: true },
        inbox: {
          targets: [{ projectionId: "thread", title: "Broken build" } as never],
          refused: [{ reason: "view-event-type", projectionId: "comments" }],
        },
      })
    )
    renderSection()
    await selectOption(await picker(), "event")
    await screen.findByRole("heading", { name: "Gets the event" })
    expect(mockResolve).toHaveBeenCalledWith(expect.objectContaining({ id: "remote-event" }))
    expect(linesUnder("Gets the event")).toEqual([
      "Workflow “name:wf-twice”, 2 times",
      "Workflow “name:wf-once”",
      "Bot “name:bot-takes”",
      "Issue board",
      "Inbox, view:thread: “Broken build”",
    ])
    expect(linesUnder("Does not get it")).toEqual([
      "Workflow “name:wf-type”: it does not listen for this kind of event",
      "Workflow “name:wf-odd”: its condition “somethingNew” is not met",
      "Bot “name:bot-off”: its plugin has not started",
      "Bot “name:bot-input”: its trigger has no account it can listen on",
      "Bot “name:bot-branch”: its condition “branch” is not met",
      "Bot “name:bot-path”: its condition “payload.event.type” is not met",
      "Inbox, view:comments: this view does not take this kind of event",
    ])
  })

  it("says that a paused account holds the event back, and when nobody gets it", async () => {
    await getDb().integrationEvents.add(storedEvent())
    mockResolve.mockResolvedValue(
      targets({
        blocked: "account-paused",
        inbox: { targets: [], refused: [{ reason: "no-subscription" }] },
      })
    )
    renderSection()
    await selectOption(await picker(), "event")
    expect(await screen.findByText(/The account is paused/)).toBeInTheDocument()
    expect(screen.getByText("Nobody gets this event.")).toBeInTheDocument()
    expect(linesUnder("Does not get it")).toEqual([
      "Inbox: no active subscription covers this event",
    ])
  })

  it("checks again on request, and says when it cannot tell", async () => {
    await getDb().integrationEvents.add(storedEvent())
    mockResolve.mockRejectedValueOnce(new Error("index unavailable"))
    renderSection()
    await selectOption(await picker(), "event")
    expect(await screen.findByText(/Couldn't work out who gets this event/)).toBeInTheDocument()
    mockResolve.mockResolvedValue(targets({ workflow: { targets: [trigger("wf")], refused: [] } }))
    await userEvent.click(screen.getByRole("button", { name: "Check again" }))
    expect(await screen.findByText("Workflow “name:wf”")).toBeInTheDocument()
    expect(screen.queryByText(/Couldn't work out/)).not.toBeInTheDocument()
  })

  it("shows the answer for the event chosen last, whichever arrives first", async () => {
    await getDb().integrationEvents.bulkAdd([
      storedEvent({ id: "slow", eventId: "slow" }),
      storedEvent({ id: "fast", eventId: "fast" }),
    ])
    let finishSlow: (value: IntegrationEventTargets) => void = () => undefined
    mockResolve.mockImplementation(({ id }: { id: string }) =>
      id === "slow"
        ? new Promise((resolve) => (finishSlow = resolve))
        : Promise.resolve(targets({ workflow: { targets: [trigger("wf-fast")], refused: [] } }))
    )
    renderSection()
    await selectOption(await picker(), "slow")
    expect(screen.getByText("Checking who gets this event…")).toBeInTheDocument()
    await selectOption(await picker(), "fast")
    expect(await screen.findByText("Workflow “name:wf-fast”")).toBeInTheDocument()
    await act(async () => {
      finishSlow(targets({ workflow: { targets: [trigger("wf-slow")], refused: [] } }))
    })
    await waitFor(() => expect(mockResolve).toHaveBeenCalledTimes(2))
    expect(screen.queryByText("Workflow “name:wf-slow”")).not.toBeInTheDocument()
  })
})
