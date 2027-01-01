jest.mock("./ssh-agent-changes", () => ({
  SshAgentChanges: () => <div data-testid="agent-changes" />,
}))
jest.mock("@/components/terminal/ssh-workspace/ssh-workspace-trust-control", () => ({
  SshWorkspaceTrustControl: ({ binding }: { binding: { remoteRoot: string } }) => (
    <div data-testid="trust">{binding.remoteRoot}</div>
  ),
}))
jest.mock("../capabilities/capability-list", () => ({
  CapabilityList: ({ surface }: { surface: { place: string } }) => (
    <div data-testid="capabilities">{surface.place}</div>
  ),
}))
jest.mock("../plugin-repositories/plugin-repositories-view", () => ({
  PluginRepositoriesView: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="repositories">{children}</div>
  ),
}))
jest.mock("../root-switcher", () => ({ RootSwitcher: () => <div data-testid="root-switcher" /> }))

import { fireEvent, render, screen } from "@testing-library/react"
import type { PluginRepositories } from "@/hooks/scm/use-plugin-repositories"
import { SshRepositoryView } from "./ssh-repository-view"
import type { SshRepository } from "./use-ssh-repository"

const repository = {
  binding: { kind: "ssh", profileId: "box", remoteRoot: "/srv/app" },
  label: "box:/srv/app",
} as SshRepository

it("reads the folder, says what is done elsewhere, and lands what agents did", () => {
  const refresh = jest.fn(async () => {})
  const rows = [{ snapshot: { groups: [{ changes: [1, 2] }, { changes: [3] }] } }]
  render(
    <SshRepositoryView
      repository={repository}
      repositories={{ rows, failures: [], refresh } as unknown as PluginRepositories}
    />
  )
  expect(screen.getByText("box:/srv/app")).toBeInTheDocument()
  expect(screen.getByTestId("trust")).toHaveTextContent("/srv/app")
  expect(screen.getByTestId("repositories")).toContainElement(screen.getByTestId("capabilities"))
  expect(screen.getByTestId("capabilities")).toHaveTextContent("ssh")
  expect(screen.getByTestId("ssh-view-changes")).toHaveTextContent("3")
  // The way back to a repository of this machine.
  expect(screen.getByTestId("root-switcher")).toBeInTheDocument()

  fireEvent.click(screen.getByTestId("ssh-refresh"))
  expect(refresh).toHaveBeenCalledWith()

  const agents = screen.getByTestId("ssh-view-agents")
  fireEvent.mouseDown(agents, { button: 0 })
  fireEvent.click(agents)
  expect(screen.getByTestId("agent-changes")).toBeInTheDocument()
})
