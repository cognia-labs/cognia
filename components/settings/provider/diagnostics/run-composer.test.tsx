/** @jest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react"
import { RunComposer, type RunComposerProps } from "./run-composer"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}))

// Radix Select needs layout APIs jsdom lacks; the composer's assertions are
// about which controls exist and what the parent is told, not the popper.
jest.mock("@/components/ui/select", () => ({
  Select: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SelectContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SelectItem: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SelectTrigger: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SelectValue: () => null,
}))

const modelField = jest.fn()
jest.mock("@/components/settings/provider/provider-model-field", () => ({
  ProviderModelField: (props: Record<string, unknown>) => {
    modelField(props)
    return <button id={props.id as string}>{props.model as string}</button>
  },
}))

const props: RunComposerProps = {
  providerId: "openai",
  providerName: "OpenAI",
  mode: "quick",
  onModeChange: jest.fn(),
  capability: "probe",
  onCapabilityChange: jest.fn(),
  modelId: "gpt-5",
  onModelIdChange: jest.fn(),
  models: [
    { id: "gpt-5", name: "GPT-5", origin: "listed", metadata: {} },
    { id: "text-embed", name: "Embed", origin: "listed", metadata: {} },
  ],
  credentialId: "chat",
  onCredentialIdChange: jest.fn(),
  credentialIds: ["chat", "saved", "pool:0", "pool:2"],
  endpoint: null,
  onEndpointChange: jest.fn(),
  endpointCandidates: [
    { id: "c1", providerId: "openai", url: "https://api.openai.com/v1", source: "current" },
  ],
  concurrency: 2,
  onConcurrencyChange: jest.fn(),
  timeoutMs: 30_000,
  onTimeoutMsChange: jest.fn(),
  remotePaidEnabled: false,
  onRemotePaidEnabledChange: jest.fn(),
  onReviewRun: jest.fn(),
  running: false,
  runDisabled: false,
}

describe("RunComposer", () => {
  beforeEach(() => jest.clearAllMocks())

  it("hides the model picker for a probe, which sends no prompt", () => {
    render(<RunComposer {...props} />)
    expect(screen.queryByText("composer.model")).not.toBeInTheDocument()
  })

  it("asks a paid test which of the provider's models to run, also one no chat can use", () => {
    render(<RunComposer {...props} capability="text-generation" />)
    expect(screen.getByLabelText("composer.model")).toHaveTextContent("gpt-5")
    expect(modelField).toHaveBeenLastCalledWith(
      expect.objectContaining({
        providerId: "openai",
        providerName: "OpenAI",
        models: props.models,
        onChange: props.onModelIdChange,
      })
    )
  })

  it("says what to do when no model of the wanted kind is known", () => {
    const publicOnly = [{ id: "p", name: "P", origin: "public" as const, metadata: {} }]
    const { rerender } = render(<RunComposer {...props} capability="embedding" models={[]} />)
    expect(screen.getByTestId("diagnostics-no-models")).toHaveTextContent(
      "composer.noEmbeddingModels"
    )
    rerender(<RunComposer {...props} capability="text-generation" models={publicOnly} />)
    expect(screen.getByTestId("diagnostics-no-models")).toHaveTextContent("composer.noModels")
    rerender(<RunComposer {...props} capability="text-generation" />)
    expect(screen.queryByTestId("diagnostics-no-models")).toBeNull()
  })

  it("names every credential it is given, a pool key by its place in the pool", () => {
    render(<RunComposer {...props} />)
    expect(screen.getByText("composer.chatCredential")).toBeInTheDocument()
    expect(screen.getByText("composer.savedCredential")).toBeInTheDocument()
    expect(screen.getByText(/composer\.poolCredential.*"index":1/)).toBeInTheDocument()
    expect(screen.getByText(/composer\.poolCredential.*"index":3/)).toBeInTheDocument()
    expect(screen.queryByText(/composer\.poolCredential.*"index":2/)).not.toBeInTheDocument()
  })

  it("offers the address the chats use, also when it lists no other", () => {
    const { rerender } = render(<RunComposer {...props} />)
    expect(screen.getByText("composer.chatEndpoint")).toBeInTheDocument()
    expect(screen.getByText("https://api.openai.com/v1")).toBeInTheDocument()
    rerender(<RunComposer {...props} endpointCandidates={[]} />)
    expect(screen.getByText("composer.chatEndpoint")).toBeInTheDocument()
  })

  it("says the paired desktop picks the credential and the endpoint on a paired client", () => {
    render(<RunComposer {...props} resolvedByHost />)
    expect(screen.getByTestId("diagnostics-endpoint-host")).toHaveTextContent(
      "composer.endpointResolvedByHost"
    )
    expect(screen.getByTestId("diagnostics-credential-host")).toHaveTextContent(
      "composer.credentialResolvedByHost"
    )
    expect(screen.queryByText("composer.chatCredential")).not.toBeInTheDocument()
    expect(screen.queryByText("composer.chatEndpoint")).not.toBeInTheDocument()
  })

  it("previews the request count for the selected mode", () => {
    const { rerender } = render(<RunComposer {...props} />)
    expect(screen.getByText(/composer\.preview.*"requests":1/)).toBeInTheDocument()
    rerender(<RunComposer {...props} mode="precise" />)
    expect(screen.getByText(/composer\.preview.*"requests":4/)).toBeInTheDocument()
  })

  it("clamps concurrency into the supported range", () => {
    render(<RunComposer {...props} />)
    const input = screen.getByLabelText("composer.concurrency")
    fireEvent.change(input, { target: { value: "99" } })
    fireEvent.blur(input)
    expect(props.onConcurrencyChange).toHaveBeenCalledWith(5)
    fireEvent.change(input, { target: { value: "0" } })
    fireEvent.blur(input)
    expect(props.onConcurrencyChange).toHaveBeenCalledWith(1)
  })

  it("floors the timeout at one second so a run cannot be configured to always fail", () => {
    render(<RunComposer {...props} />)
    const input = screen.getByLabelText("composer.timeout")
    fireEvent.change(input, { target: { value: "10" } })
    fireEvent.blur(input)
    expect(props.onTimeoutMsChange).toHaveBeenCalledWith(1_000)
    fireEvent.change(input, { target: { value: "600000" } })
    fireEvent.blur(input)
    expect(props.onTimeoutMsChange).toHaveBeenLastCalledWith(120_000)
  })

  it("proposes a run rather than starting one", () => {
    render(<RunComposer {...props} />)
    fireEvent.click(screen.getByRole("button", { name: "composer.reviewRun" }))
    expect(props.onReviewRun).toHaveBeenCalledTimes(1)
  })

  it("refuses to queue a second run while one is in flight", () => {
    render(<RunComposer {...props} running />)
    expect(screen.getByRole("button", { name: "composer.reviewRun" })).toBeDisabled()
  })

  it("refuses to run an incomplete configuration", () => {
    render(<RunComposer {...props} runDisabled />)
    expect(screen.getByRole("button", { name: "composer.reviewRun" })).toBeDisabled()
  })
})
