/**
 * The command a user runs to manage a package with its host's own CLI.
 *
 * Cognia installs, removes and toggles Pi packages itself; the other five
 * hosts manage their own packages, so the center shows the exact command
 * instead of running it. Where a host has no CLI for an action the answer is
 * `null` and the UI points at the host's own settings instead.
 *
 * Syntax, checked against each host on 2026-12-18:
 * - Claude Code (code.claude.com/docs/en/plugins/cli-reference.md):
 *   `claude plugin install|uninstall|enable|disable|update <plugin>@<mkt>
 *   [-s user|project|local]`, `claude plugin marketplace add <source>`.
 * - Codex CLI (openai/codex `codex-rs/cli/src/plugin_cmd.rs`):
 *   `codex plugin add|remove <plugin>@<mkt>`, `codex plugin marketplace
 *   add|upgrade <…>`; no enable/disable command (`/plugins` or config.toml).
 * - Gemini CLI (google-gemini/gemini-cli `packages/cli/src/commands/
 *   extensions`): `gemini extensions install <source>`, `uninstall <name>`,
 *   `enable|disable [--scope user|workspace] <name>`, `update <name>`.
 * - OpenCode (opencode.ai/docs/plugins): `opencode plugin add|remove <spec>`,
 *   `opencode plugin update [name]`, all against the global config; a
 *   project's plugins and every enable/disable are edits to `opencode.json`.
 * - Cursor: no plugin CLI is documented; plugins are managed in the app.
 * - Pi: `pi install|remove <spec> [-l --approve]`,
 *   `pi update --extension <spec> [--approve]` (or `pi install` for pinned npm)
 *   (`../mutate.ts`); enable/disable is `pi config`, an interactive TUI.
 */

import { parsePiSource } from "../identity"
import { shellQuote } from "../mutate"
import type { AgentHost, HostPackage } from "./types"

export type HostPackageAction = "install" | "uninstall" | "enable" | "disable" | "update"

type CommandPackage = Pick<HostPackage, "id" | "name" | "scope" | "source">

function claudeScope(pkg: CommandPackage): string {
  return pkg.scope === "project" ? " -s project" : " -s user"
}

/**
 * The host-native command for `action` on `pkg`, or null when the host offers
 * no CLI for it. `osFamily` picks the shell quoting (`windows` → cmd).
 */
export function hostNativeCommand(
  host: AgentHost,
  pkg: CommandPackage,
  action: HostPackageAction,
  osFamily?: string
): string | null {
  const q = (value: string) => shellQuote(value, osFamily)
  switch (host) {
    case "claude-code": {
      const id = q(pkg.source.kind === "marketplace" ? pkg.source.spec : pkg.id)
      const scope = claudeScope(pkg)
      switch (action) {
        case "install": {
          const marketplace = pkg.source.marketplace
          const add =
            marketplace && marketplace.kind !== "local"
              ? `claude plugin marketplace add ${q(marketplace.spec)} && `
              : ""
          return `${add}claude plugin install ${id}${scope}`
        }
        case "uninstall":
          return `claude plugin uninstall ${id}${scope}`
        case "enable":
          return `claude plugin enable ${id}${scope}`
        case "disable":
          return `claude plugin disable ${id}${scope}`
        case "update":
          return `claude plugin update ${id}${scope}`
      }
      break
    }
    case "codex": {
      const spec = pkg.source.kind === "marketplace" ? pkg.source.spec : pkg.id
      const id = q(spec)
      const marketplaceName = spec.includes("@") ? spec.slice(spec.lastIndexOf("@") + 1) : null
      switch (action) {
        case "install": {
          const marketplace = pkg.source.marketplace
          const add =
            marketplace && marketplace.kind !== "local"
              ? `codex plugin marketplace add ${q(marketplace.spec)} && `
              : ""
          return `${add}codex plugin add ${id}`
        }
        case "uninstall":
          return `codex plugin remove ${id}`
        case "update":
          return marketplaceName ? `codex plugin marketplace upgrade ${q(marketplaceName)}` : null
        case "enable":
        case "disable":
          return null
      }
      break
    }
    case "gemini-cli": {
      const name = q(pkg.name)
      const scope = pkg.scope === "project" ? "workspace" : "user"
      switch (action) {
        case "install":
          return pkg.source.spec && pkg.source.kind !== "unknown"
            ? `gemini extensions install ${q(pkg.source.spec)}`
            : null
        case "uninstall":
          return `gemini extensions uninstall ${name}`
        case "enable":
          return `gemini extensions enable --scope ${scope} ${name}`
        case "disable":
          return `gemini extensions disable --scope ${scope} ${name}`
        case "update":
          return `gemini extensions update ${name}`
      }
      break
    }
    case "opencode": {
      // The plugin subcommands edit the global config only.
      if (pkg.scope === "project") return null
      switch (action) {
        case "install":
          return `opencode plugin add ${q(pkg.source.spec || pkg.id)}`
        case "uninstall":
          return `opencode plugin remove ${q(pkg.source.spec || pkg.id)}`
        case "update":
          return pkg.source.kind === "npm" ? `opencode plugin update ${q(pkg.name)}` : null
        case "enable":
        case "disable":
          return null
      }
      break
    }
    case "cursor":
      return null
    case "pi": {
      const localFlags = pkg.scope === "project" ? " -l --approve" : ""
      const approveFlag = pkg.scope === "project" ? " --approve" : ""
      const spec = q(pkg.source.spec)
      switch (action) {
        case "install":
          return `pi install ${spec}${localFlags}`
        case "uninstall":
          return `pi remove ${spec}${localFlags}`
        case "update": {
          const parsed = parsePiSource(pkg.source.spec)
          if (parsed.kind === "npm" && parsed.version) {
            return `pi install ${spec}${localFlags}`
          }
          // `pi update` rejects `-l`/`--local`; pass `--approve` for project scope.
          return `pi update --extension ${spec}${approveFlag}`
        }
        case "enable":
        case "disable":
          return null
      }
      break
    }
  }
  return null
}
