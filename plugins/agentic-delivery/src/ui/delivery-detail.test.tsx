/**
 * @jest-environment jsdom
 */
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react"

// The fake host's tables are Maps: read them once per dependency change.
jest.mock("@cognia/plugin-ui", () => ({
  ...jest.requireActual("@cognia/plugin-ui"),
  useLiveQuery: jest.requireActual("./ui.test-helpers").usePlainLiveQuery,
}))

import {
  createFakeHost,
  deliveryWaitingOnAcceptance,
  deliveryWaitingOnPlan,
  passDelivery,
  pendingKey,
} from "../delivery.test-helpers"
import { runHref } from "./decision-card"
import { DeliveryDetail, issueHref } from "./delivery-detail"
import { en, registerDeliveryI18n } from "./ui.test-helpers"

let unregister: () => void
beforeAll(() => {
  unregister = registerDeliveryI18n()
})
afterAll(() => unregister())
afterEach(cleanup)

describe("DeliveryDetail", () => {
  it("shows the stage, the plan, the timeline and the way to the issue and the run", async () => {
    const host = createFakeHost()
    const delivery = await deliveryWaitingOnPlan(host)
    render(<DeliveryDetail context={host.context} delivery={delivery} />)

    expect(
      screen.getByText(en("ui.stageOf", { stage: en("stage.plan"), index: 2, total: 7 }))
    ).toBeInTheDocument()
    const plan = screen.getByRole("region", { name: en("ui.plan.label") })
    expect(within(plan).getByText(delivery.plan!.summary)).toBeInTheDocument()
    expect(within(plan).getAllByRole("listitem")).toHaveLength(delivery.plan!.steps.length)
    const timeline = await screen.findByTestId("delivery-timeline")
    expect(within(timeline).getByText(en("ui.event.planned"))).toBeInTheDocument()
    expect(within(timeline).getByText(en("ui.event.started"))).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: en("ui.openIssue") }))
    expect(host.context.ui.navigate).toHaveBeenCalledWith(issueHref(delivery.issueId))
    fireEvent.click(screen.getAllByRole("button", { name: en("ui.openRun") }).at(-1)!)
    expect(host.context.ui.navigate).toHaveBeenCalledWith(runHref(delivery.rootId))
  })

  it("lets a person merge an accepted change under the merged profile", async () => {
    const host = createFakeHost({ config: { profile: "merged" } })
    const waiting = await deliveryWaitingOnAcceptance(host)
    host.answer(pendingKey(host, "acceptance"), "approve")
    const { delivery } = await passDelivery(host, waiting, "pass-accept")
    expect(delivery.wait).toMatchObject({ kind: "merge" })
    const merge = jest.spyOn(host.context.changesets, "merge")
    render(<DeliveryDetail context={host.context} delivery={delivery} />)

    expect(
      screen.getByRole("link", {
        name: en("ui.openPullRequest", { number: delivery.pullRequest!.number }),
      })
    ).toHaveAttribute("href", delivery.pullRequest!.url)
    fireEvent.click(screen.getByRole("button", { name: en("ui.merge.action") }))
    await act(async () => undefined)
    expect(merge).toHaveBeenCalledWith({
      changesetId: "cs-1",
      rootId: delivery.rootId,
      decisionId: delivery.acceptance!.decisionId,
    })
    expect(await screen.findByText(en("ui.merge.merged"))).toBeInTheDocument()
  })

  it("says why the Host refused a merge", async () => {
    const host = createFakeHost({ config: { profile: "merged" } })
    const waiting = await deliveryWaitingOnAcceptance(host)
    host.answer(pendingKey(host, "acceptance"), "approve")
    const { delivery } = await passDelivery(host, waiting, "pass-accept")
    jest
      .spyOn(host.context.changesets, "merge")
      .mockResolvedValueOnce({ outcome: "refused", reason: "head_moved" })
    render(<DeliveryDetail context={host.context} delivery={delivery} />)
    fireEvent.click(screen.getByRole("button", { name: en("ui.merge.action") }))
    expect(await screen.findByText(en("ui.merge.refused.head_moved"))).toBeInTheDocument()
  })

  it("shows pending merge receipt state and offers retry when GitHub merged but local save failed", async () => {
    const host = createFakeHost({ config: { profile: "merged" } })
    const waiting = await deliveryWaitingOnAcceptance(host)
    host.answer(pendingKey(host, "acceptance"), "approve")
    const { delivery } = await passDelivery(host, waiting, "pass-accept")
    const cs = (await host.context.changesets.get("cs-1"))!
    jest.spyOn(host.context.changesets, "merge").mockResolvedValueOnce({
      outcome: "merged_receipt_pending",
      changeset: cs,
      number: 7,
      headSha: cs.headSha,
      mergeSha: "abcdef123456",
      error: "store busy",
    })
    render(<DeliveryDetail context={host.context} delivery={delivery} />)
    fireEvent.click(screen.getByRole("button", { name: en("ui.merge.action") }))
    expect(
      await screen.findByText(
        en("ui.merge.merged_receipt_pending", {
          number: 7,
          sha: "abcdef1",
          error: "store busy",
        })
      )
    ).toBeInTheDocument()
    expect(screen.getByRole("button", { name: en("ui.merge.retryReceipt") })).toBeInTheDocument()
  })

  it("names why an ended delivery ended, and offers no merge", async () => {
    const host = createFakeHost()
    const waiting = await deliveryWaitingOnPlan(host)
    host.answer(pendingKey(host, "plan"), "reject")
    const { delivery } = await passDelivery(host, waiting, "pass-reject")
    render(<DeliveryDetail context={host.context} delivery={delivery} />)
    expect(screen.getByText(en("ui.end.plan-rejected"))).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: en("ui.merge.action") })).not.toBeInTheDocument()
    expect(screen.queryByTestId("delivery-decision-card")).not.toBeInTheDocument()
  })

  it("shows pending cleanup state on a stopped delivery with unreleased resources (R3-L8)", async () => {
    const host = createFakeHost()
    const waiting = await deliveryWaitingOnPlan(host)
    const stopped = {
      ...waiting,
      status: "stopped" as const,
      wait: undefined,
      pendingCleanup: ["release-hold" as const, "release-workspace" as const],
    }
    render(<DeliveryDetail context={host.context} delivery={stopped} />)
    expect(screen.getByTestId("delivery-pending-cleanup")).toHaveTextContent(
      en("ui.cleanup.pending", { steps: "release-hold, release-workspace" })
    )
  })
})
