/** @jest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react"
import { RunConfirmDialog, type RunConfirmDialogProps } from "./run-confirm-dialog"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}))

const target = (
  overrides: Partial<RunConfirmDialogProps["targets"][number]> = {}
): RunConfirmDialogProps["targets"][number] => ({
  id: "t1",
  providerId: "openai",
  modelId: "gpt-5",
  credentialFingerprint: "credential:openai:key:0123456789abcdef",
  endpoint: "https://relay.example/v1",
  capability: "text-generation",
  credentials: {},
  billable: true,
  ...overrides,
})

const props: RunConfirmDialogProps = {
  open: true,
  onOpenChange: jest.fn(),
  targets: [target({ capability: "probe", modelId: undefined, billable: false })],
  requestCount: 4,
  estimatedCostUsd: 0.0025,
  unknownCost: false,
  free: true,
  limits: { maxOutputTokens: 256, maxRequestsPerJob: 20, maxEstimatedCostUsd: 1 },
  onConfirm: jest.fn(),
}

describe("RunConfirmDialog", () => {
  beforeEach(() => jest.clearAllMocks())

  it("renders nothing while closed", () => {
    render(<RunConfirmDialog {...props} open={false} />)
    expect(screen.queryByText("confirm.title")).not.toBeInTheDocument()
  })

  it("gates even a free probe, showing the request count", () => {
    render(<RunConfirmDialog {...props} />)
    expect(screen.getByText("confirm.title")).toBeInTheDocument()
    expect(screen.getByText(/"requests":4/)).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "confirm.runFree" })).toBeInTheDocument()
  })

  it("labels the action as paid when the run costs money", () => {
    render(<RunConfirmDialog {...props} free={false} />)
    expect(screen.getByRole("button", { name: "confirm.runPaid" })).toBeInTheDocument()
  })

  it("formats the estimated cost in dollars", () => {
    render(<RunConfirmDialog {...props} free={false} />)
    expect(screen.getByText(/\$0\.002500/)).toBeInTheDocument()
  })

  it("names the model, address and key of every target that is about to run", () => {
    render(
      <RunConfirmDialog
        {...props}
        free={false}
        targets={[
          target(),
          target({
            id: "t2",
            modelId: "gpt-5-mini",
            credentialFingerprint: "credential:openai:none",
          }),
        ]}
      />
    )
    expect(screen.getByText("gpt-5")).toBeInTheDocument()
    expect(screen.getByText("gpt-5-mini")).toBeInTheDocument()
    expect(screen.getByText('https://relay.example/v1 · key:{"name":"012345"}')).toBeInTheDocument()
    expect(screen.getByText('https://relay.example/v1 · none:{"name":""}')).toBeInTheDocument()
  })

  it("says who decides on a paired client, which knows neither address nor key", () => {
    render(<RunConfirmDialog {...props} targets={[target({ endpoint: "" })]} />)
    expect(screen.getByText("composer.endpointResolvedByHost")).toBeInTheDocument()
  })

  it("promises no hidden retry only for a run that makes none", () => {
    const { rerender } = render(<RunConfirmDialog {...props} />)
    expect(screen.getByText("confirm.probeRetries")).toBeInTheDocument()
    expect(screen.queryByText("confirm.noFallback")).not.toBeInTheDocument()
    rerender(<RunConfirmDialog {...props} free={false} targets={[target()]} />)
    expect(screen.getByText("confirm.noFallback")).toBeInTheDocument()
    expect(screen.queryByText("confirm.probeRetries")).not.toBeInTheDocument()
  })

  it("says the cost is unknown rather than implying it is zero", () => {
    render(<RunConfirmDialog {...props} free={false} unknownCost estimatedCostUsd={0} />)
    expect(screen.getByText(/confirm\.unknownCost/)).toBeInTheDocument()
    expect(screen.queryByText(/\$0\.000000/)).not.toBeInTheDocument()
  })

  it("shows the hard ceilings the job runs under", () => {
    render(<RunConfirmDialog {...props} />)
    expect(screen.getByText(/"tokens":256.*"requests":20.*"budget":1/)).toBeInTheDocument()
  })

  it("confirms through the parent", () => {
    render(<RunConfirmDialog {...props} />)
    fireEvent.click(screen.getByRole("button", { name: "confirm.runFree" }))
    expect(props.onConfirm).toHaveBeenCalledTimes(1)
  })
})
