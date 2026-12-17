import { TERMINAL_DOCK_TOOL_NAMES } from "./agent-tools"
import { SSH_WORKSPACE_TOOL_NAMES } from "./ssh-workspace-tools"
import terminal from "./module"

describe("the terminal manifest", () => {
  it("delegates consent for bound preview requests to the interactive host and retains network write policy", () => {
    for (const tool of ["terminal_browser_open", "terminal_browser_action"] as const) {
      expect(terminal.tools!.declare[tool]).toEqual({
        consent: "allow",
        effect: "write",
        network: true,
      })
    }
  })
  it("declares a stable module whose real-world smoke is still owed", () => {
    expect(terminal).toMatchObject({ id: "terminal", kind: "module", stage: "stable" })
    expect(terminal.acceptance).toEqual({ realSmoke: "pending" })
  })

  it("keeps the lightweight SSH workspace in its own directories and declares the SFTP client it uses", () => {
    // ADR-0082 D1.2: the workspace lives in lib/terminal/, not a second owner.
    expect("owns" in terminal).toBe(false)
    expect(terminal.dependsOn).toEqual(expect.arrayContaining(["sftp", "editor"]))
  })

  it("declares the dock tools without a tier: two writes and two reads, none cancellable", async () => {
    const declare = terminal.tools!.declare
    expect({
      terminal_dock_spawn: declare.terminal_dock_spawn,
      terminal_dock_write: declare.terminal_dock_write,
      terminal_dock_read_recent: declare.terminal_dock_read_recent,
      terminal_dock_wait_for_exit: declare.terminal_dock_wait_for_exit,
    }).toEqual({
      terminal_dock_spawn: { consent: "default", effect: "write", cancellable: false },
      terminal_dock_write: { consent: "default", effect: "write", cancellable: false },
      terminal_dock_read_recent: { consent: "default", effect: "read", cancellable: false },
      terminal_dock_wait_for_exit: { consent: "default", effect: "read", cancellable: false },
    })
    const { toolFamily } = await terminal.tools!.load()
    expect(typeof toolFamily.run).toBe("function")
  })

  it("declares the SSH workspace tools under the global permission system: no tier, honest effects, over the network", () => {
    const declare = terminal.tools!.declare
    expect({
      ssh_workspace_list: declare.ssh_workspace_list,
      ssh_workspace_read: declare.ssh_workspace_read,
      ssh_workspace_write: declare.ssh_workspace_write,
      ssh_workspace_exec: declare.ssh_workspace_exec,
    }).toEqual({
      ssh_workspace_list: {
        consent: "default",
        effect: "read",
        cancellable: false,
        network: true,
      },
      ssh_workspace_read: {
        consent: "default",
        effect: "read",
        cancellable: false,
        network: true,
      },
      ssh_workspace_write: {
        consent: "default",
        effect: "write",
        cancellable: false,
        network: true,
      },
      // The command honours the call's cancel signal: it is stopped on the host.
      ssh_workspace_exec: {
        consent: "default",
        effect: "write",
        network: true,
      },
    })
    // Every declared name is one the family runs, and nothing else is declared.
    expect(Object.keys(declare).sort()).toEqual(
      [
        "terminal_browser_action",
        "terminal_browser_open",
        ...TERMINAL_DOCK_TOOL_NAMES,
        ...SSH_WORKSPACE_TOOL_NAMES,
      ].sort()
    )
  })

  it("contributes the SSH workspace grant and context lazily", async () => {
    const grant = await terminal.capabilityContributions!.load()
    expect(grant.contributions.map((entry) => entry.id)).toEqual(["ssh-workspace-local-tools"])
    const context = await terminal.context!.load()
    expect(context.contributions.map((entry) => entry.id)).toEqual(["ssh-workspace"])
  })

  it("contributes the palette's project actions and SSH workspace rows", async () => {
    const { searchProviders } = await terminal.searchProviders!()
    expect(searchProviders.map((provider) => provider.id)).toEqual(
      expect.arrayContaining(["builtin.ssh-workspaces.recent", "builtin.ssh-workspaces.open"])
    )
  })

  it("contributes its prompts lazily", async () => {
    const { prompts } = await terminal.prompts!()
    expect(prompts).toHaveLength(3)
  })
})
