import { defineHostModule } from "@/lib/modules/define"

// The integrated terminal (ADR-0031, ADR-0033): local, SSH, serial and
// paired-host sessions, the dock, shell intelligence and the AI shell. A
// manifest module so the agent's dock tools are its own contribution rather
// than a branch in the kernel's plugin-tool dispatcher (ADR-0250 §14
// amendment).
export default defineHostModule({
  id: "terminal",
  kind: "module",
  stage: "stable",
  acceptance: { realSmoke: "pending" },
  // What the terminal builds on (G4 checks this equals what it imports).
  dependsOn: [
    "agent-ecosystem",
    "chat",
    "companion",
    "device",
    "editor",
    "file-viewer",
    "plugin",
    "sftp",
    "twin",
    "vscode-compat",
    "workflow",
    "workspace",
  ],
  // What other modules may import: sessions and their registries, the dock
  // runners, SSH profiles and connections, shell detection and completion,
  // the personal-egress lease a terminal opened for a run holds, and the
  // hooks a pane mounts a transport or an SSH connection with. And the
  // lightweight SSH workspace (ADR-0082 D1.2): its binding, its open request,
  // its facade, its trust, its trust-gated Git channel (a Squad's member
  // worktrees and integration run through it), and the parts the chat chip,
  // the composer gates, the dock's Workspace pane, the devices card and the
  // hand-off dialog draw. And one mounted terminal and the end of its
  // command, for a view that runs a command of its own and shows it in place.
  api: [
    "components/terminal/ssh-workspace/remote-workspace-pane.tsx",
    "components/terminal/ssh-workspace/ssh-workspace-host-guidance.tsx",
    "components/terminal/ssh-workspace/ssh-workspace-trust-control.tsx",
    "components/terminal/terminal-instance.tsx",
    "hooks/terminal/use-ssh-connect.tsx",
    "hooks/terminal/use-ssh-workspace-trust.ts",
    "hooks/terminal/use-terminal-transport.ts",
    "lib/terminal/agent-session.ts",
    "lib/terminal/await-command-end.ts",
    "lib/terminal/base-session.ts",
    "lib/terminal/collaboration/session-shares.ts",
    "lib/terminal/completion/path-provider.ts",
    "lib/terminal/completion/shell-builtins.ts",
    "lib/terminal/completion/spec/index.ts",
    "lib/terminal/completion/spec/resolve.ts",
    "lib/terminal/completion/tokenize.ts",
    "lib/terminal/dock-tool-handler.ts",
    "lib/terminal/headless-exec.ts",
    "lib/terminal/headless-session-registry.ts",
    "lib/terminal/host-capabilities.ts",
    "lib/terminal/host-settings.ts",
    "lib/terminal/lightweight-ssh-workspace.ts",
    "lib/terminal/personal-egress.ts",
    "lib/terminal/pick-transport.ts",
    "lib/terminal/preview-tools.ts",
    "lib/terminal/project-actions.ts",
    "lib/terminal/remote-api.ts",
    "lib/terminal/run-cognia.ts",
    "lib/terminal/run-in-dock.ts",
    "lib/terminal/saved-ssh-hosts.ts",
    "lib/terminal/script-runner.ts",
    "lib/terminal/session-registry.ts",
    "lib/terminal/session.ts",
    "lib/terminal/shell-detect.ts",
    "lib/terminal/spawn-orchestrator.ts",
    "lib/terminal/ssh-connect.ts",
    "lib/terminal/ssh-exec-jobs.ts",
    "lib/terminal/ssh-forwarding.ts",
    "lib/terminal/ssh-host-key.ts",
    "lib/terminal/ssh-probe.ts",
    "lib/terminal/ssh-profiles.ts",
    "lib/terminal/ssh-workspace-binding.ts",
    "lib/terminal/ssh-workspace-git.ts",
    "lib/terminal/ssh-workspace-open.ts",
    "lib/terminal/ssh-workspace-trust.ts",
    "lib/terminal/tab-appearance.ts",
    "lib/terminal/terminal-links.ts",
    "lib/terminal/terminal-settings-link.ts",
    "lib/terminal/types.ts",
    "stores/terminal/terminal-store.ts",
  ],
  prompts: () => import("./prompts"),
  // ⌘K: the active workspace's declared project actions (ADR-0268 P2), and the
  // lightweight SSH workspaces: recently opened ones and "Open SSH workspace…"
  // per saved host (ADR-0082 D1.2).
  searchProviders: () => import("./search-providers"),
  // A conversation bound to a lightweight SSH workspace runs without the local
  // file and shell tools, which would act on this desktop (ADR-0198 grant).
  capabilityContributions: { load: () => import("./ssh-workspace-grant") },
  // And is told where it works, which tools reach it and whether the folder
  // is trusted this turn.
  context: { load: () => import("./ssh-workspace-context") },
  // The agent's dock tools (`./agent-tools.ts`), offered only when the person
  // lets agents use the dock. They never had a tier, so the run's own
  // approval decides (`"default"`). Opening a tab and typing into one change
  // the person's shell (`write`); reading a tab's recent commands and
  // waiting for its command to end only read. None of the runners takes a
  // cancel signal: a write waits for the command it typed.
  tools: {
    declare: {
      // This admits a request to the interactive CLI only while the user has
      // bound a preview. The handler validates the exact page and requires
      // fresh human consent before every operation and snapshot disclosure.
      // A generic preliminary prompt would offer a meaningless permanent grant.
      terminal_browser_open: { consent: "allow", effect: "write", network: true },
      terminal_browser_action: { consent: "allow", effect: "write", network: true },
      terminal_dock_spawn: { consent: "default", effect: "write", cancellable: false },
      terminal_dock_write: { consent: "default", effect: "write", cancellable: false },
      terminal_dock_read_recent: { consent: "default", effect: "read", cancellable: false },
      terminal_dock_wait_for_exit: { consent: "default", effect: "read", cancellable: false },
      // A conversation bound to a lightweight SSH workspace (`./ssh-workspace-tools.ts`):
      // the session's mode decides, as for the local reads, edits and shell
      // they stand in for; an untrusted folder refuses the write and the
      // command whatever the mode. Only the command takes a cancel signal:
      // a cancelled call stops it on the host. Every one reaches the SSH
      // host, so a personal-egress-fenced turn has none of them, not even
      // the reads: the path leaves this desktop.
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
      ssh_workspace_exec: {
        consent: "default",
        effect: "write",
        network: true,
      },
    },
    load: () => import("./agent-tools"),
  },
  // Its workflow nodes (ADR-0250 §14 `workflowNodes`): the dock command, the persistent sessions
  // (which register their run-end release) and the script-file node. The workflow engine loads
  // them before it looks an executor up.
  workflowNodes: { load: () => import("./workflow-nodes") },
})
