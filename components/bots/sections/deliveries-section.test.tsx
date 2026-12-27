/** @jest-environment jsdom */

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"

import type { BotWriteReadiness } from "@/hooks/bots/use-bot-control-writes"
import type { BotConsoleRow } from "@/lib/bot/console/bot-rows"
import { botRetryDeliveryId } from "@/lib/bot/events/envelope"
import type { BotEventDeliveryRow } from "@/lib/db/bot-types"

const replayDelivery = jest.fn(async (_deliveryId: string) => undefined)
let pending = new Set<string>()
let deliveries: { rows: BotEventDeliveryRow[]; loading: boolean } = { rows: [], loading: false }
let readiness: BotWriteReadiness = {
  route: "local",
  availability: { state: "available", reason: "local-host" },
  can: true,
}

const showMoreRecent = jest.fn()
const showMoreFailed = jest.fn()
/** What the hook answers beyond the rows at hand: other pages, and what they link to. */
let elsewhere: { failedTotal?: number; hasMoreRecent?: boolean; linked?: BotEventDeliveryRow[] } =
  {}
jest.mock("@/hooks/bots/use-bot-deliveries", () => ({
  // The hook's split of the same rows into its two lists.
  useBotDeliveries: () => {
    const failed = deliveries.rows.filter((row) => row.status === "deadletter")
    const total = elsewhere.failedTotal ?? failed.length
    return {
      loading: deliveries.loading,
      recent: {
        rows: deliveries.rows.filter((row) => row.status !== "deadletter"),
        hasMore: elsewhere.hasMoreRecent ?? false,
      },
      failed: { rows: failed, total, hasMore: total > failed.length },
      linked: new Map(
        [...deliveries.rows, ...(elsewhere.linked ?? [])].map((row) => [row.id, row])
      ),
      showMoreRecent: () => showMoreRecent(),
      showMoreFailed: () => showMoreFailed(),
    }
  },
}))
jest.mock("@/hooks/bots/use-bot-control-writes", () => ({
  useBotWriteReadiness: () => readiness,
  useBotControlActions: () => ({
    pending,
    replayDelivery: (id: string) => replayDelivery(id),
    setTriggerArmed: jest.fn(),
    runNow: jest.fn(),
  }),
}))

const cancelAutomation = jest.fn()
jest.mock("@/hooks/bots/use-bot-lifecycle-actions", () => ({
  useBotLifecycleReadiness: () => ({ canAutomation: true }),
  useBotLifecycleActions: () => ({
    pending: new Set(),
    controlAutomation: (...args: unknown[]) => cancelAutomation(...args),
  }),
}))

import { BotDeliveriesSection } from "./deliveries-section"

function row(): BotConsoleRow {
  return {
    id: "boti_1",
    definitionId: "acme:review",
    source: "plugin",
    name: "Review",
    executor: "handler",
    status: "enabled",
    scope: { kind: "account" },
    orphaned: false,
    problems: [],
    triggers: [],
    armedTriggers: 0,
    unboundSlots: [],
    requiredSlots: [],
    credentials: [],
    config: {},
    deadLetters: 0,
    updatedAt: 10,
  }
}

function delivery(over: Partial<BotEventDeliveryRow> = {}): BotEventDeliveryRow {
  return {
    id: "bdl_1",
    eventId: "bev_1",
    installationId: "boti_1",
    triggerId: "push",
    source: "integration",
    type: "pull_request.opened",
    dedupKey: "boti_1::bev_1",
    status: "succeeded",
    attempts: 1,
    nextAttemptAt: 0,
    envelope: {} as BotEventDeliveryRow["envelope"],
    receivedAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...over,
  }
}

beforeEach(() => {
  replayDelivery.mockClear()
  pending = new Set<string>()
  deliveries = { rows: [], loading: false }
  elsewhere = {}
  showMoreRecent.mockClear()
  showMoreFailed.mockClear()
  readiness = {
    route: "local",
    availability: { state: "available", reason: "local-host" },
    can: true,
  }
})

describe("BotDeliveriesSection", () => {
  it("lists a delivery with its status, attempts and error", () => {
    deliveries = {
      rows: [delivery({ status: "deadletter", attempts: 5, lastError: "token expired" })],
      loading: false,
    }
    render(<BotDeliveriesSection row={row()} />)
    const item = screen.getByTestId("bot-delivery-bdl_1")
    expect(item).toHaveAttribute("data-status", "deadletter")
    expect(item).toHaveTextContent("Gave up")
    expect(item).toHaveTextContent("5 attempts")
    expect(item).toHaveTextContent("token expired")
  })

  it("offers replay only on a dead letter", () => {
    // Replay resets the attempt budget. Doing that to a delivery that is
    // merely backing off hands it attempts it has not earned.
    deliveries = {
      rows: [delivery({ id: "bdl_ok" }), delivery({ id: "bdl_dead", status: "deadletter" })],
      loading: false,
    }
    render(<BotDeliveriesSection row={row()} />)
    expect(screen.queryByTestId("bot-delivery-replay-bdl_ok")).not.toBeInTheDocument()
    expect(screen.getByTestId("bot-delivery-replay-bdl_dead")).toBeInTheDocument()
  })

  it("routes replay through the facade", async () => {
    deliveries = { rows: [delivery({ status: "deadletter" })], loading: false }
    render(<BotDeliveriesSection row={row()} />)
    fireEvent.click(screen.getByTestId("bot-delivery-replay-bdl_1"))
    await waitFor(() => expect(replayDelivery).toHaveBeenCalledWith("bdl_1"))
  })

  it.each(["dismissed", "failed"] as const)(
    "retries a terminal %s result via the same paired facade",
    async (status) => {
      readiness = {
        route: "remote",
        availability: { state: "available", reason: "local-host" },
        can: true,
      }
      deliveries = {
        rows: [delivery({ status, runId: "failed-run", lastError: "invalid_result_report" })],
        loading: false,
      }
      render(<BotDeliveriesSection row={row()} />)
      expect(screen.getByRole("link", { name: "View run" })).toHaveAttribute(
        "href",
        "/agent-runs?run=failed-run"
      )
      fireEvent.click(screen.getByRole("button", { name: "Retry" }))
      await waitFor(() => expect(replayDelivery).toHaveBeenCalledWith("bdl_1"))
    }
  )

  it("links the successor and previous execution without offering a duplicate retry", () => {
    const original = delivery({ status: "dismissed", runId: "old/run" })
    // As a paired client's mirror holds it: a digest id and a shell envelope,
    // so `retryOf` is the only link back.
    const successor = delivery({
      id: botRetryDeliveryId(original),
      eventId: `bev_integration_retry:${"0".repeat(64)}`,
      status: "pending",
      retryOf: original.id,
      envelope: {
        deliveryId: botRetryDeliveryId(original),
        source: "integration",
        type: "pull_request.opened",
      } as BotEventDeliveryRow["envelope"],
    })
    deliveries = { rows: [successor, original], loading: false }
    const { rerender } = render(<BotDeliveriesSection row={row()} />)
    expect(
      within(screen.getByTestId("bot-delivery-bdl_1")).queryByRole("button", { name: "Retry" })
    ).toBeNull()
    expect(screen.getByText("Retry queued")).toBeInTheDocument()
    expect(screen.getByRole("link", { name: "Previous run" })).toHaveAttribute(
      "href",
      "/agent-runs?run=old%2Frun"
    )
    successor.runId = "new/run"
    rerender(<BotDeliveriesSection row={row()} />)
    expect(screen.getByRole("link", { name: "Retry run" })).toHaveAttribute(
      "href",
      "/agent-runs?run=new%2Frun"
    )
  })

  it("lists what gave up apart from the rest, with the count of all of them", () => {
    deliveries = {
      rows: [delivery({ id: "ok" }), delivery({ id: "dead", status: "deadletter" })],
      loading: false,
    }
    elsewhere = { failedTotal: 501, hasMoreRecent: true }
    render(<BotDeliveriesSection row={row()} />)

    const failed = screen.getByRole("list", { name: "501 gave up" })
    expect(within(failed).getByTestId("bot-delivery-dead")).toBeInTheDocument()
    expect(within(failed).queryByTestId("bot-delivery-ok")).not.toBeInTheDocument()
    expect(
      within(screen.getByRole("list", { name: "Recent" })).getByTestId("bot-delivery-ok")
    ).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "Show more deliveries that gave up" }))
    expect(showMoreFailed).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole("button", { name: "Show more recent deliveries" }))
    expect(showMoreRecent).toHaveBeenCalledTimes(1)
  })

  it("never offers a second Retry, though the first one's delivery is on neither list", () => {
    const dead = delivery({ id: "dead", status: "deadletter", runId: "old" })
    deliveries = { rows: [dead], loading: false }
    elsewhere = {
      linked: [delivery({ id: botRetryDeliveryId(dead), retryOf: "dead", runId: "new" })],
    }
    render(<BotDeliveriesSection row={row()} />)

    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument()
    expect(screen.getByRole("link", { name: "Retry run" })).toHaveAttribute(
      "href",
      "/agent-runs?run=new"
    )
  })

  it("does not take an event caused by a run for a Retry of it", () => {
    // A Bot reacting to this run's own `bot.run.failed` names it as the cause,
    // and is a new event, not the Retry: the original still offers one.
    const original = delivery({ status: "dismissed", runId: "old/run" })
    const reaction = delivery({
      id: "bdl_reaction",
      eventId: "bev_bot_run_bot_bdl_1:failed",
      status: "pending",
      envelope: {
        provenance: { causationEventIds: [original.eventId] },
      } as BotEventDeliveryRow["envelope"],
    })
    deliveries = { rows: [reaction, original], loading: false }
    render(<BotDeliveriesSection row={row()} />)
    expect(
      within(screen.getByTestId("bot-delivery-bdl_1")).getByRole("button", { name: "Retry" })
    ).toBeInTheDocument()
    expect(screen.queryByText("Retry queued")).not.toBeInTheDocument()
    expect(screen.queryByRole("link", { name: "Previous run" })).not.toBeInTheDocument()
  })

  it("does not replay skipped deliveries or pending requests", () => {
    deliveries = {
      rows: [delivery({ id: "skipped", status: "dismissed" }), delivery({ status: "deadletter" })],
      loading: false,
    }
    pending.add("delivery:bdl_1")
    render(<BotDeliveriesSection row={row()} />)
    expect(within(screen.getByTestId("bot-delivery-skipped")).queryByRole("button")).toBeNull()
    expect(screen.getByRole("button", { name: "Retry" })).toBeDisabled()
  })

  it("says why replay is unavailable, but only when there is one to replay", () => {
    readiness = {
      route: "unavailable",
      availability: { state: "unsupported", reason: "requires-companion" },
      can: false,
    }
    const { unmount } = render(<BotDeliveriesSection row={row()} />)
    // No dead letter yet, so no refusal to explain.
    expect(screen.queryByTestId("bot-replay-blocked")).not.toBeInTheDocument()
    unmount()

    deliveries = { rows: [delivery({ status: "deadletter" })], loading: false }
    render(<BotDeliveriesSection row={row()} />)
    expect(screen.getByTestId("bot-replay-blocked")).toHaveTextContent(
      "This browser cannot run Bots"
    )
    expect(screen.getByTestId("bot-delivery-replay-bdl_1")).toBeDisabled()
  })

  it("shows placeholder bars while loading, not an empty state", () => {
    deliveries = { rows: [], loading: true }
    render(<BotDeliveriesSection row={row()} />)
    expect(screen.getByTestId("bot-deliveries-loading")).toBeInTheDocument()
    expect(screen.queryByText("No deliveries")).not.toBeInTheDocument()
  })

  it("explains an empty queue rather than rendering nothing", () => {
    render(<BotDeliveriesSection row={row()} />)
    expect(screen.getByText("No deliveries")).toBeInTheDocument()
  })

  it("paints a parked delivery as needing someone, not as settled", () => {
    // A run waiting on a person is the one row on the list that will never
    // move on its own.
    deliveries = { rows: [delivery({ status: "parked" })], loading: false }
    render(<BotDeliveriesSection row={row()} />)
    expect(screen.getByTestId("bot-delivery-bdl_1")).toHaveTextContent("Waiting")
  })
})

it("allows delivery metadata and run links to wrap in narrow cards", () => {
  deliveries = { rows: [delivery({ status: "deadletter", runId: "run_1" })], loading: false }
  render(<BotDeliveriesSection row={row()} />)
  expect(screen.getByText("pull_request.opened").parentElement).toHaveClass("flex-wrap")
  expect(screen.getByRole("link").parentElement).toHaveClass("flex-wrap")
  expect(screen.getByTestId("bot-delivery-replay-bdl_1")).toBeEnabled()
})

it("cancels an accepted delivery before an execution run exists", async () => {
  deliveries = { rows: [delivery({ status: "pending", runId: undefined })], loading: false }
  render(<BotDeliveriesSection row={row()} />)
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
  expect(cancelAutomation).toHaveBeenCalledWith("boti_1", "cancel", "bdl_1")
})
