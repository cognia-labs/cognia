import { listBuiltinTools, namespaced } from "@/lib/settings/builtin-tools"

import { createSshWorkspaceExecutionContext } from "./ssh-workspace-binding"
import {
  KEPT_BUILTIN_TOOLS,
  SDK_NATIVE_LOCAL_TOOLS,
  contributions,
  sshWorkspaceDeniedLocalTools,
} from "./ssh-workspace-grant"

const SSH_SESSION = {
  id: "chat-1",
  executionContext: createSshWorkspaceExecutionContext(
    { kind: "ssh", profileId: "ssh-1", remoteRoot: "/srv/app" },
    "t"
  ),
}

describe("the SSH workspace's capability grant (ADR-0198)", () => {
  const [grant] = contributions

  it("refuses the turn rather than run it with the local tools when it cannot apply", () => {
    expect(contributions).toHaveLength(1)
    expect(grant).toMatchObject({ id: "ssh-workspace-local-tools", failure: "refuse-turn" })
  })

  it("denies every local file and shell tool in a bound conversation", () => {
    const produced = grant.produce({ session: SSH_SESSION } as never)
    const deny = (produced as { tools: { deny: string[] } }).tools.deny
    for (const tool of SDK_NATIVE_LOCAL_TOOLS) expect(deny).toContain(tool)
    for (const tool of [
      "bash",
      "read",
      "write",
      "edit",
      "glob",
      "grep",
      "git_commit",
      "start_process",
    ]) {
      expect(deny).toContain(tool)
      expect(deny).toContain(namespaced(tool))
    }
    for (const tool of [
      "sandbox_bash",
      "sandbox_write",
      "terminal_dock_spawn",
      "terminal_dock_write",
    ]) {
      expect(deny).toContain(tool)
      expect(deny).toContain(`mcp__cognia-plugin-tools__${tool}`)
    }
    expect(new Set(deny).size).toBe(deny.length)
  })

  it("keeps the tools that act on no machine, and the web, skills, memory and remote tools", () => {
    const deny = sshWorkspaceDeniedLocalTools()
    for (const kept of KEPT_BUILTIN_TOOLS) {
      expect(deny).not.toContain(kept)
      expect(deny).not.toContain(namespaced(kept))
    }
    for (const kept of [
      "WebFetch",
      "WebSearch",
      "Skill",
      "ssh_workspace_list",
      "ssh_workspace_read",
      "ssh_workspace_write",
      "ssh_workspace_exec",
      "mcp__cognia-plugin-tools__ssh_workspace_exec",
    ]) {
      expect(deny).not.toContain(kept)
    }
    // Every built-in that is not kept goes: the catalog decides, not a hand list.
    const notKept = listBuiltinTools()
      .map((tool) => tool.name)
      .filter((name) => !KEPT_BUILTIN_TOOLS.has(name))
    expect(deny).toEqual(expect.arrayContaining(notKept))
  })

  it("leaves any other conversation alone", () => {
    expect(grant.produce({ session: { id: "x" } } as never)).toBeNull()
    expect(
      grant.produce({
        session: {
          id: "y",
          executionContext: { location: "local", projectId: "p", projectRoot: "/r" },
        },
      } as never)
    ).toBeNull()
  })
})
