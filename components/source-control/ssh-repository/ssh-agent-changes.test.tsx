jest.mock("./ssh-scm", () => ({ createSshScm: jest.fn(() => ({ host: "h", service: "s" })) }))
const mockView = jest.fn((_props: unknown) => null)
jest.mock("../agent-changes/agent-changes-view", () => ({
  AgentChangesView: (props: unknown) => mockView(props),
}))

import { render } from "@testing-library/react"
import { SshAgentChanges } from "./ssh-agent-changes"

it("reads and lands the folder's changesets through its own Git", () => {
  render(<SshAgentChanges binding={{ kind: "ssh", profileId: "box", remoteRoot: "/srv/app" }} />)
  expect(mockView).toHaveBeenCalledWith({
    rootDir: "/srv/app",
    projectId: null,
    host: "h",
    service: "s",
  })
})
