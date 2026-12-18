/** @jest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react"

import type { DeploymentProfile } from "@cognia/provider-types/provider-profile"
import { TeammateExecutionBindingField } from "./teammate-execution-binding-field"
import { resolveAgentExecutionEnvironment } from "@/lib/ai/agent/execution/host-environment"
import {
  __resetDeploymentCooldownsForTests,
  coolDownDeployment,
} from "@/lib/squads/teammate/member-execution-target"

function deployment(id: string, extra: Partial<DeploymentProfile> = {}): DeploymentProfile {
  return {
    id,
    providerRef: id,
    endpoint: `https://${id}.example`,
    transportProfileRef: "tp-test",
    credentialProfileRef: { kind: "legacy-provider-settings", providerId: id },
    models: [],
    legacyProviderId: id,
    enabled: true,
    ...extra,
  }
}
// The deployment profile store the pickers list.
let deployments: DeploymentProfile[] | undefined = []
jest.mock("@/hooks/data/use-client-live-query", () => ({
  useClientLiveQuery: () => deployments,
}))
jest.mock("@/lib/db/provider-profiles", () => ({
  listDeploymentProfiles: async () => deployments ?? [],
}))

jest.mock("@/lib/ai/agent/execution/host-environment", () => ({
  ...jest.requireActual("@/lib/ai/agent/execution/host-environment"),
  resolveAgentExecutionEnvironment: jest.fn(() => ({ isTauri: false, isHeadlessHost: true })),
}))

const flags: Record<string, boolean> = {
  agentTeamRemoteDispatch: false,
}
let hosts: Array<Record<string, unknown>> = []

// Keys only, but a value-bearing key spells its values so the preview's
// reason (another namespace) can be asserted.
jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values && ("reason" in values || "deployment" in values)
      ? `${key}:${JSON.stringify(values)}`
      : key,
}))
jest.mock("@/hooks/agent/use-agent-execution-flag", () => ({
  useAgentExecutionFlag: (flag: string) => flags[flag] ?? false,
}))
jest.mock("@/hooks/fleet/use-fleet-snapshot", () => ({
  useFleetSnapshot: () => ({ snapshot: { hosts } }),
}))
jest.mock("@/stores/settings", () => ({
  useSettingsStore: (selector: (state: unknown) => unknown) =>
    selector({ settings: { developer: {} } }),
}))
jest.mock("@/components/ui/select", () => ({
  ...(() => {
    const React = jest.requireActual<typeof import("react")>("react")
    const SelectContext = React.createContext<(value: string) => void>(() => undefined)
    return {
      Select: ({
        children,
        onValueChange,
      }: {
        children: React.ReactNode
        onValueChange?: (value: string) => void
      }) => (
        <SelectContext.Provider value={onValueChange ?? (() => undefined)}>
          <div>{children}</div>
        </SelectContext.Provider>
      ),
      SelectContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
      SelectItem: ({
        children,
        disabled,
        value,
      }: {
        children: React.ReactNode
        disabled?: boolean
        value: string
      }) => {
        const onValueChange = React.useContext(SelectContext)
        return (
          <button disabled={disabled} onClick={() => onValueChange(value)}>
            {children}
          </button>
        )
      },
      SelectTrigger: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
      SelectValue: () => null,
    }
  })(),
}))

describe("TeammateExecutionBindingField remote prerequisites", () => {
  beforeEach(() => {
    flags.agentTeamRemoteDispatch = false
    hosts = []
    deployments = []
    __resetDeploymentCooldownsForTests()
  })

  it("keeps an offline pinned host visible while disabling remote targets", () => {
    render(
      <TeammateExecutionBindingField
        value={{ mode: "inherit", executionTarget: { mode: "pinned", hostRef: "device:saved" } }}
        onChange={jest.fn()}
      />
    )

    expect(screen.getByRole("button", { name: "hostAuto" })).toBeDisabled()
    expect(screen.getByRole("button", { name: "hostPinnedOffline" })).toBeDisabled()
    expect(screen.getByText("remoteDispatchDisabled")).toBeInTheDocument()
    expect(screen.queryByText("hostWaitingWarning")).not.toBeInTheDocument()
    expect(resolveAgentExecutionEnvironment).toHaveBeenCalled()
    expect(screen.getByText("previewOrchestrated")).toBeInTheDocument()
  })

  it("shows the effective inherited host and its disabled-dispatch reason", () => {
    render(
      <TeammateExecutionBindingField
        value={{ mode: "inherit" }}
        teamDefault={{
          mode: "inherit",
          executionTarget: { mode: "pinned", hostRef: "device:team" },
        }}
        onChange={jest.fn()}
      />
    )
    expect(screen.getByRole("button", { name: "hostPinnedOffline" })).toBeDisabled()
    expect(screen.getByText("remoteDispatchDisabled")).toBeInTheDocument()
  })

  it("enables only profile-ready remote hosts after all gates are active", () => {
    flags.agentTeamRemoteDispatch = true
    hosts = [
      { hostRef: "device:ready", online: true, placementReady: true },
      { hostRef: "device:legacy", online: true, placementReady: false },
      { hostRef: "device:offline", online: false, placementReady: true },
    ]
    render(<TeammateExecutionBindingField value={{ mode: "inherit" }} onChange={jest.fn()} />)

    expect(screen.getByRole("button", { name: "hostAuto" })).toBeEnabled()
    const pinned = screen.getAllByRole("button", { name: "hostPinned" })
    expect(pinned[0]).toBeEnabled()
    expect(pinned[1]).toBeDisabled()
    expect(screen.getByRole("button", { name: "hostPinnedOffline" })).toBeDisabled()
  })

  // Task Workspace is GA, so it is no longer one of the axes: what remains is
  // the remote-dispatch flag and a placement-ready worker.
  it.each([
    [false, true],
    [true, false],
  ])("keeps remote auto disabled when one prerequisite is missing", (dispatch, profile) => {
    flags.agentTeamRemoteDispatch = dispatch
    hosts = profile ? [{ hostRef: "device:ready", online: true, placementReady: true }] : []
    const { unmount } = render(
      <TeammateExecutionBindingField value={undefined} onChange={jest.fn()} />
    )
    expect(screen.getByRole("button", { name: "hostAuto" })).toBeDisabled()
    unmount()
  })

  it("labels an advertised offline host and preserves the waiting warning", () => {
    flags.agentTeamRemoteDispatch = true
    hosts = [{ hostRef: "device:offline", online: false, placementReady: true }]
    render(
      <TeammateExecutionBindingField
        value={{ mode: "pinned", executionTarget: { mode: "pinned", hostRef: "device:offline" } }}
        teamDefault={{ mode: "inherit" }}
        onChange={jest.fn()}
      />
    )

    expect(screen.getByRole("button", { name: "hostPinnedOffline" })).toBeDisabled()
    expect(screen.getByText("hostWaitingWarning")).toBeInTheDocument()
    // Nothing pinned yet: the pickers offer the unpinned choice, never a text box.
    expect(screen.getByRole("button", { name: "deploymentNone" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "credentialNone" })).toBeInTheDocument()
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument()
  })

  it("routes binding, host, policy, and ref edits through the shared field", () => {
    flags.agentTeamRemoteDispatch = true
    hosts = [{ hostRef: "device:ready", online: true, placementReady: true }]
    const onChange = jest.fn()
    const { rerender } = render(
      <TeammateExecutionBindingField
        value={{
          mode: "pinned",
          runtimePolicy: "ai-sdk",
          modelRole: "fast",
          deploymentRef: "old",
          credentialProfileRef: "credential:old",
          executionTarget: { mode: "pinned", hostRef: "device:ready" },
        }}
        onChange={onChange}
      />
    )

    fireEvent.click(screen.getByRole("button", { name: "modeInherit" }))
    fireEvent.click(screen.getByRole("button", { name: "modePinned" }))
    fireEvent.click(screen.getByRole("button", { name: "modePool" }))
    fireEvent.click(screen.getByRole("button", { name: "hostLocal" }))
    fireEvent.click(screen.getByRole("button", { name: "hostAuto" }))
    fireEvent.click(screen.getByRole("button", { name: "hostPinned" }))
    fireEvent.click(screen.getByRole("button", { name: "runtimeAuto" }))
    fireEvent.click(screen.getByRole("button", { name: "runtimeAiSdk" }))
    fireEvent.click(screen.getByRole("button", { name: "modelRoleInherit" }))
    fireEvent.click(screen.getByRole("button", { name: "modelRolePrimary" }))

    fireEvent.click(screen.getByRole("button", { name: "deploymentNone" }))
    fireEvent.click(screen.getByRole("button", { name: "credentialNone" }))

    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ executionTarget: { mode: "auto" } })
    )
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ deploymentRef: undefined }))
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ credentialProfileRef: undefined })
    )
    // Saved refs the store does not know stay visible, marked, and not selectable.
    expect(screen.getAllByRole("button", { name: "unknownRef" })).toHaveLength(2)
    expect(screen.getByText("unknownDeploymentWarning")).toBeInTheDocument()

    rerender(
      <TeammateExecutionBindingField
        value={{ mode: "pool", candidateIds: ["a"], executionTarget: { mode: "colocate" } }}
        onChange={onChange}
      />
    )
    expect(screen.getByText("noDeployments")).toBeInTheDocument()
  })
})

describe("TeammateExecutionBindingField reference pickers", () => {
  beforeEach(() => {
    flags.agentTeamRemoteDispatch = false
    hosts = []
    __resetDeploymentCooldownsForTests()
    deployments = [
      deployment("openai", { modelRoles: { primary: "gpt-5.6", fast: "gpt-5.6-mini" } }),
      deployment("relay", {
        credentialProfileRef: { kind: "subscription-vault", providerId: "relay" },
      }),
      deployment("off", { enabled: false }),
    ]
  })

  it("pins a deployment from the store, offering only its own credential", () => {
    const onChange = jest.fn()
    const { rerender } = render(
      <TeammateExecutionBindingField value={{ mode: "pinned" }} onChange={onChange} />
    )
    // Unpinned: every visible deployment's credential, in words.
    expect(screen.getByRole("button", { name: "credentialProviderKey" })).toBeEnabled()
    expect(screen.getByRole("button", { name: "credentialVault" })).toBeEnabled()
    expect(screen.getByRole("button", { name: "deploymentOff" })).toBeDisabled()
    fireEvent.click(screen.getByRole("button", { name: "relay" }))
    expect(onChange).toHaveBeenLastCalledWith({ mode: "pinned", deploymentRef: "relay" })

    rerender(
      <TeammateExecutionBindingField
        value={{ mode: "pinned", deploymentRef: "provider:relay" }}
        onChange={onChange}
      />
    )
    expect(screen.queryByRole("button", { name: "credentialProviderKey" })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "credentialVault" }))
    expect(onChange).toHaveBeenLastCalledWith({
      mode: "pinned",
      deploymentRef: "provider:relay",
      credentialProfileRef: "vault:relay",
    })
    // The worker-style spelling is the same deployment: not flagged unknown.
    expect(screen.queryByText("unknownDeploymentWarning")).not.toBeInTheDocument()
  })

  it("previews what the turn runs on, and why a binding cannot run", () => {
    const { rerender } = render(
      <TeammateExecutionBindingField
        value={{ mode: "pinned", deploymentRef: "openai", modelRole: "fast" }}
        onChange={jest.fn()}
      />
    )
    expect(screen.getByTestId("execution-binding-preview")).toHaveTextContent(
      /previewRunsOn:.*"deployment":"openai".*"model":"gpt-5.6-mini"/
    )

    rerender(
      <TeammateExecutionBindingField
        value={{ mode: "pinned", deploymentRef: "openai" }}
        selection={{ provider: "anthropic", model: "claude-sonnet-4-6", source: "member" }}
        onChange={jest.fn()}
      />
    )
    expect(screen.getByTestId("execution-binding-preview")).toHaveAttribute(
      "data-issue",
      "provider_conflict"
    )
    expect(screen.getByTestId("execution-binding-preview")).toHaveTextContent(/previewInvalid/)

    // The Squad default judged as a Squad default: its own level's pair must agree.
    rerender(
      <TeammateExecutionBindingField
        scope="team"
        value={{ mode: "pinned", deploymentRef: "openai" }}
        selection={{ provider: "anthropic", model: "claude-sonnet-4-6", source: "team" }}
        onChange={jest.fn()}
      />
    )
    expect(screen.getByTestId("execution-binding-preview")).toHaveAttribute(
      "data-issue",
      "provider_conflict"
    )
  })

  it("edits a pool by ticking deployments, keeping pick order and unknown ids visible", () => {
    const onChange = jest.fn()
    render(
      <TeammateExecutionBindingField
        value={{ mode: "pool", candidateIds: ["gone", "relay"] }}
        onChange={onChange}
      />
    )
    expect(screen.getByRole("checkbox", { name: "relay" })).toBeChecked()
    expect(screen.getByRole("checkbox", { name: "deploymentOff" })).toBeDisabled()
    fireEvent.click(screen.getByRole("checkbox", { name: "openai" }))
    expect(onChange).toHaveBeenLastCalledWith({
      mode: "pool",
      candidateIds: ["gone", "relay", "openai"],
    })
    fireEvent.click(screen.getByRole("checkbox", { name: "unknownRef" }))
    expect(onChange).toHaveBeenLastCalledWith({ mode: "pool", candidateIds: ["relay"] })
  })

  it("says a pool is cooling down instead of calling it broken", () => {
    coolDownDeployment("openai", 30_000)
    render(
      <TeammateExecutionBindingField
        value={{ mode: "pool", candidateIds: ["openai"] }}
        onChange={jest.fn()}
      />
    )
    expect(screen.getByTestId("execution-binding-preview")).toHaveTextContent("previewCooling")
  })
})
