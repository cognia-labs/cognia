import { render, screen } from "@testing-library/react"

const entryProps: Array<Record<string, unknown>> = []
jest.mock("@/components/devices/host-install/host-install-sheet", () => ({
  SshHostInstallEntry: (props: Record<string, unknown>) => {
    entryProps.push(props)
    return <div data-testid="mock-install-entry" />
  },
}))

import { SshWorkspaceHostGuidance } from "./ssh-workspace-host-guidance"

const BINDING = { profileId: "ssh-1", remoteRoot: "/srv/app" }

describe("SshWorkspaceHostGuidance", () => {
  beforeEach(() => {
    entryProps.length = 0
  })

  it.each([
    ["offlineRuns" as const, /continue while this desktop is offline/],
    ["sandboxIsolation" as const, /Sandbox isolation/],
    ["scheduledTasks" as const, /Scheduled tasks/],
    ["bots" as const, /Bots and IM channels/],
    ["externalClis" as const, /External agent CLIs/],
  ])("names %s and offers the installer for the bound host", (capability, text) => {
    render(<SshWorkspaceHostGuidance binding={BINDING} capability={capability} />)
    const guidance = screen.getByTestId("ssh-workspace-host-guidance")
    expect(guidance).toHaveAttribute("data-capability", capability)
    expect(guidance).toHaveTextContent(text)
    expect(guidance).toHaveTextContent(/Install Cognia Host/)
    expect(screen.getByTestId("mock-install-entry")).toBeInTheDocument()
    expect(entryProps.at(-1)).toEqual({ profileId: "ssh-1" })
  })
})
