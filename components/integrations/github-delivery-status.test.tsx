import { render, screen } from "@testing-library/react"
import type {
  GithubDeliveryCatchUp,
  GithubMissedDelivery,
  IntegrationAccountRow,
} from "@/lib/db/integration-types"
import { GithubDeliveryStatus } from "./github-delivery-status"

const missed = (over: Partial<GithubMissedDelivery>): GithubMissedDelivery => ({
  guid: "guid-1",
  deliveryId: "1",
  event: "issues.opened",
  firstTriedAt: "2026-12-20T00:00:00.000Z",
  state: "waiting",
  requests: 0,
  ...over,
})
const show = (
  progress?: Partial<GithubDeliveryCatchUp>,
  over: Partial<IntegrationAccountRow> = {}
) =>
  render(
    <GithubDeliveryStatus
      account={
        {
          providerId: "github-app",
          remoteAccountId: "42",
          ...(progress
            ? { deliveryCatchUp: { unread: [], settledGuids: [], missed: [], ...progress } }
            : {}),
          ...over,
        } as IntegrationAccountRow
      }
    />
  )

it("says when missed deliveries were checked and what is still on its way", () => {
  show({
    checkedAt: "2026-12-20T10:00:00.000Z",
    unread: [{ cursor: "c" }],
    missed: [
      missed({}),
      missed({ guid: "guid-2", state: "requested", installationId: "42" }),
      missed({ guid: "guid-3", installationId: "43" }),
    ],
  })
  expect(screen.getByText(/^Missed deliveries last checked:/)).toBeInTheDocument()
  expect(screen.getByText("Older deliveries are still being checked.")).toBeInTheDocument()
  expect(
    screen.getByText("2 missed events are being requested from GitHub again")
  ).toBeInTheDocument()
  expect(screen.queryByRole("status")).not.toBeInTheDocument()
})

it("lists the events that cannot be recovered, and why", () => {
  show({
    missed: [
      missed({ state: "gaveUp", gaveUpBecause: "tooOld" }),
      missed({ guid: "guid-2", state: "gaveUp", gaveUpBecause: "refused", event: undefined }),
    ],
  })
  expect(screen.getByText("2 events could not be recovered")).toBeInTheDocument()
  const [first, second] = screen.getAllByRole("listitem", { hidden: true })
  expect(first).toHaveTextContent(
    /issues\.opened .* GitHub only delivers again for three days · guid-1/
  )
  expect(second).toHaveTextContent(/Unknown event .* GitHub refused to deliver it again · guid-2/)
})

it("reports a failed check and a limit GitHub set", () => {
  show({ error: { status: 502, at: "x" }, pausedUntil: "2026-12-20T11:00:00.000Z" })
  expect(screen.getByRole("status")).toHaveTextContent("GitHub answered with status 502")
  expect(screen.getByText(/^GitHub asked Cognia to wait until/)).toBeInTheDocument()
})

it("tells an account that was never checked from one that missed nothing", () => {
  const { unmount } = show()
  expect(screen.getByText("Not checked yet.")).toBeInTheDocument()
  unmount()
  show({ checkedAt: "2026-12-20T10:00:00.000Z" })
  expect(screen.getByText("No event was missed.")).toBeInTheDocument()
})

it("does not claim that nothing was missed while checking fails or is unfinished", () => {
  const checkedAt = "2026-12-20T10:00:00.000Z"
  const { unmount } = show({ checkedAt, error: { status: 502, at: "x" } })
  expect(screen.queryByText("No event was missed.")).not.toBeInTheDocument()
  unmount()
  show({ checkedAt, unread: [{ cursor: "c" }] })
  expect(screen.queryByText("No event was missed.")).not.toBeInTheDocument()
})

it("says while GitHub has not confirmed a webhook change", () => {
  const webhookChange = { secretHandle: "new", webhookUrl: "https://x.example", retiredHandles: [] }
  const { unmount } = show(undefined, { webhookChange })
  expect(screen.getByRole("status")).toHaveTextContent("has not confirmed the new webhook settings")
  unmount()
  show({}, { webhookChange: { ...webhookChange, switched: true } })
  expect(screen.queryByRole("status")).not.toBeInTheDocument()
})
