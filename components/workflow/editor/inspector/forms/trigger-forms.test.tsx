import { fireEvent, render } from "@testing-library/react"

import {
  ManualTriggerConfig,
  CronConfig,
  ConnectorInboundConfig,
  ConnectorSystemTriggerConfig,
  IntegrationEventTriggerConfig,
  ChatMessageTriggerConfig,
  GoalCompletedTriggerConfig,
  WorkflowCompletedTriggerConfig,
  WebhookTriggerConfig,
  TeamTriggerConfig,
  DesktopEventTriggerConfig,
  PetEventTriggerConfig,
} from "./trigger-forms"

describe("trigger-forms export surface", () => {
  it("exports its workflow inspector forms", () => {
    expect(
      [
        ManualTriggerConfig,
        CronConfig,
        ConnectorInboundConfig,
        ConnectorSystemTriggerConfig,
        IntegrationEventTriggerConfig,
        ChatMessageTriggerConfig,
        GoalCompletedTriggerConfig,
        WorkflowCompletedTriggerConfig,
        WebhookTriggerConfig,
        TeamTriggerConfig,
        DesktopEventTriggerConfig,
        PetEventTriggerConfig,
      ].every((form) => typeof form === "function")
    ).toBe(true)
  })
})

describe("WebhookTriggerConfig", () => {
  it("edits the delivery id header that keys a retried delivery", () => {
    const onChange = jest.fn()
    const { container } = render(
      <WebhookTriggerConfig params={{ path: "incoming" }} onChange={onChange} />
    )
    const input = container.querySelector('[data-field="deliveryIdHeader"] input')
    if (!input) throw new Error("no delivery id header field")
    fireEvent.change(input, { target: { value: "X-GitHub-Delivery" } })
    expect(onChange).toHaveBeenCalledWith({
      path: "incoming",
      deliveryIdHeader: "X-GitHub-Delivery",
    })
  })
})

describe("CronConfig", () => {
  it("renders catch-up window and max missed runs controls for bounded-all policy", () => {
    const onChange = jest.fn()
    const { getByTestId } = render(
      <CronConfig
        params={{
          cron: "0 * * * *",
          timezone: "UTC",
          missedRunPolicy: "bounded-all",
          catchupWindowMs: 900_000,
          maxMissedRuns: 3,
        }}
        onChange={onChange}
      />
    )
    const windowInput = getByTestId("workflow-cron-catchup-window") as HTMLInputElement
    expect(windowInput.value).toBe("15")
    fireEvent.change(windowInput, { target: { value: "30" } })
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        missedRunPolicy: "bounded-all",
        catchupWindowMs: 1_800_000,
      })
    )

    const maxInput = getByTestId("workflow-cron-max-missed") as HTMLInputElement
    expect(maxInput.value).toBe("3")
    fireEvent.change(maxInput, { target: { value: "7" } })
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        missedRunPolicy: "bounded-all",
        maxMissedRuns: 7,
      })
    )
  })
})
