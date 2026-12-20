/** @jest-environment jsdom */

import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { NotificationDeliveryIntent } from "@cognia/plugin-contract/types/notifications/delivery"
import type { UnifiedExecutionRow } from "@/lib/execution/monitor-model"

jest.mock("next-intl", () => ({
  useTranslations: (ns: string) => (key: string) => `${ns}.${key}`,
  useFormatter: () => ({ relativeTime: () => "1m ago" }),
  useNow: () => new Date(0),
}))

// Resolve the query the component hands each call — the real hook is a Dexie
// live-query; here it runs once against the mocked lib functions.
jest.mock("@/hooks/data", () => {
  const React = jest.requireActual<typeof import("react")>("react")
  return {
    useClientLiveQuery: (query: () => Promise<unknown>, deps: unknown[], initial: unknown) => {
      const [v, setV] = React.useState(initial)
      React.useEffect(() => {
        let cancelled = false
        Promise.resolve(query()).then((r) => {
          if (!cancelled) setV(r)
        })
        return () => {
          cancelled = true
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, deps)
      return v
    },
  }
})

let intents: NotificationDeliveryIntent[]
const targetLabels = new Map<string, string>()
const cancelDelivery = jest.fn(async (_id: string) => undefined)
const retryDelivery = jest.fn(async (_id: string, _opts?: unknown) => undefined)
jest.mock("@/lib/notifications/api", () => ({
  listNotificationDeliveriesForRun: jest.fn(async (runId: string) =>
    intents.filter((i) => i.logicalKey?.startsWith(`run:${runId}:`))
  ),
  cancelNotificationDelivery: (id: string) => cancelDelivery(id),
  retryNotificationDelivery: (id: string, opts?: unknown) => retryDelivery(id, opts),
}))
jest.mock("@/lib/db/notification-targets", () => ({
  getNotificationTarget: jest.fn(async (id: string) =>
    targetLabels.has(id) ? { label: targetLabels.get(id) } : undefined
  ),
}))

import { RunNotificationsTab } from "./run-notifications-tab"

function intent(over: Partial<NotificationDeliveryIntent>): NotificationDeliveryIntent {
  return {
    id: "i1",
    scopeKey: "k",
    scope: { namespaceId: "n", accountId: "a", authorityHostId: "h" },
    operationKey: "op",
    targetId: "t1",
    targetAddress: { kind: "feishu-webhook", endpointSecretRef: "r", region: "feishu" },
    targetVersion: 1,
    purpose: "terminal-state",
    category: "run.terminal",
    status: "accepted",
    attemptCount: 1,
    logicalKey: "run:run-1:terminal",
    createdAt: 1,
    updatedAt: 1,
    ...over,
  } as NotificationDeliveryIntent
}

const row = { runId: "run-1" } as UnifiedExecutionRow

beforeEach(() => {
  intents = []
  targetLabels.clear()
})

it("shows an empty state when the run produced no external notifications", async () => {
  render(<RunNotificationsTab row={row} />)
  expect(await screen.findByTestId("run-notifications-empty")).toBeInTheDocument()
})

it("lists each delivery intent with its target label, purpose, and status", async () => {
  targetLabels.set("t1", "On-call webhook")
  intents = [
    intent({ id: "i1", status: "accepted", purpose: "terminal-state" }),
    intent({
      id: "i2",
      status: "failed",
      purpose: "approval-request",
      logicalKey: "run:run-1:approval",
    }),
  ]
  render(<RunNotificationsTab row={row} />)
  // Wait for the label map — it resolves a tick after the intents render.
  expect((await screen.findAllByText("On-call webhook")).length).toBeGreaterThan(0)
  const rows = await screen.findAllByTestId("run-notification-intent")
  expect(rows).toHaveLength(2)
  expect(screen.getByText(/agentRuns\.notifications\.status\.accepted/)).toBeInTheDocument()
  expect(screen.getByText(/agentRuns\.notifications\.status\.failed/)).toBeInTheDocument()
  expect(
    screen.getByText(/agentRuns\.notifications\.purpose\.approval-request/)
  ).toBeInTheDocument()
})

it("falls back to the target id when the target row is gone", async () => {
  intents = [intent({ id: "i1", targetId: "deleted-t" })]
  render(<RunNotificationsTab row={row} />)
  expect(await screen.findByText("deleted-t")).toBeInTheDocument()
})

it("wires operator cancel and retry actions for queued, failed, and unknown intents (F04/F11)", async () => {
  intents = [
    intent({ id: "i-queued", status: "queued", createdAt: 3 }),
    intent({ id: "i-failed", status: "failed", createdAt: 2 }),
    intent({ id: "i-unknown", status: "delivery-unknown", createdAt: 1 }),
  ]
  render(<RunNotificationsTab row={row} />)
  await userEvent.click(await screen.findByTestId("cancel-delivery-intent"))
  await waitFor(() => expect(cancelDelivery).toHaveBeenCalledWith("i-queued"))

  await userEvent.click(screen.getByTestId("retry-delivery-intent"))
  await waitFor(() => expect(retryDelivery).toHaveBeenCalledWith("i-failed", undefined))

  await userEvent.click(screen.getByTestId("force-retry-delivery-intent"))
  await waitFor(() =>
    expect(retryDelivery).toHaveBeenCalledWith("i-unknown", { forceUnknown: true })
  )
})
