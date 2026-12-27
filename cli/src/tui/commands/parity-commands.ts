/**
 * Slash-command descriptors for the Claude-Code / OpenCode parity cluster:
 * `/context`, `/compact`, `/export`, `/resume`, `/continue`, `/doctor`, `/init`.
 *
 * `/context` and `/compact` are pure handlers (a notice / a send). `/export`,
 * `/doctor`, and `/init` emit a `runtime` {@link CommandEffect} routed to their
 * controllers in `runtime/index.ts`. `/resume` opens the session-selection
 * panel (the `openSessions` effect, shared with `/sessions`); `/continue` emits
 * the dedicated `resumeLast` effect the App resolves against the session store.
 */
import { createCliTranslator } from "../i18n"
import { enumCompleteArg, parseBooleanToggle } from "./command-builders"
import { buildCompactEffect } from "./compact-effect"
import { rt } from "./runtime-handler"
import type { CommandContext, CommandDescriptor, CommandEffect } from "./types"

type RewindScope = "conversation" | "files" | "both"

/** The `/rewind` subcommand that names each scope. */
export const REWIND_SUBCOMMAND: Record<RewindScope, string> = {
  both: "apply",
  files: "files",
  conversation: "conversation",
}

/**
 * `/rewind <subcommand> [seq]`: an explicit decimal seq rewinds; no seq opens
 * the picker for that scope, so a bare subcommand never writes anything.
 */
function rewindEffect(ctx: CommandContext, scope: RewindScope): CommandEffect {
  const arg = ctx.args.trim()
  if (arg === "") return { kind: "rewindList", scope }
  if (!/^\d+$/.test(arg)) {
    const t = createCliTranslator(ctx.config.locale, "cliUiRewind")
    return { kind: "notice", message: t("usage", { scope: REWIND_SUBCOMMAND[scope] }) }
  }
  return { kind: "rewind", seq: Number(arg), scope }
}

/** Bare `/rewind`: the picker, or the scope choice for `/rewind <seq>`. */
function rewindRoot(ctx: CommandContext): CommandEffect {
  const arg = ctx.args.trim()
  if (arg === "") return { kind: "rewindList" }
  if (/^\d+$/.test(arg)) return { kind: "rewindScopes", seq: Number(arg) }
  const t = createCliTranslator(ctx.config.locale, "cliUiRewind")
  return { kind: "notice", message: t("usage", { scope: REWIND_SUBCOMMAND.both }) }
}

export const PARITY_COMMANDS: CommandDescriptor[] = [
  {
    name: "context",
    aliases: ["ctx"],
    description: "inspect context usage, cache, loaded items and configuration",
    category: "system",
    // Routes through the runtime so it can append the SDK's live, authoritative
    // context breakdown (getContextUsage) on top of the pure estimate.
    handler: rt("context", "run"),
  },
  {
    name: "compact",
    description: "compact the conversation to free context",
    category: "system",
    argumentHint: "[--from <checkpoint>] [focus instructions]",
    handler: buildCompactEffect,
  },
  {
    name: "diff",
    aliases: ["changes"],
    description: "review changed files, or compare this branch against a git ref",
    argumentHint: "[-w] [base-ref]",
    category: "system",
    handler: (ctx) => {
      const args = ctx.args.trim()
      const ignoreWhitespace = /^-w(?:\s|$)/.test(args)
      const baseRef = ignoreWhitespace ? args.slice(2).trim() : args
      return {
        kind: "gitDiff",
        ...(baseRef ? { baseRef } : {}),
        ...(ignoreWhitespace ? { ignoreWhitespace } : {}),
      }
    },
  },
  {
    name: "analyze",
    aliases: ["debug"],
    description: "ask the agent to diagnose the last failed !command",
    category: "system",
    handler: () => ({ kind: "analyzeBash" }),
  },
  {
    name: "export",
    description: "export this session to a file",
    category: "session",
    argumentHint: "[markdown | json | jsonl]",
    handler: rt("export", "run"),
  },
  {
    name: "resume",
    description: "pick a past session to resume (or /resume <id>)",
    category: "session",
    argumentHint: "[id]",
    // Bare → the session-selection panel (the same picker `/sessions` uses);
    // with an id → resume that session directly — mirrors Claude Code's
    // `--resume [id]`. The direct "most recent" path is `/continue` below.
    handler: (ctx) => {
      const id = ctx.args.trim()
      return id ? { kind: "resumeSession", id } : { kind: "openSessions" }
    },
  },
  {
    name: "continue",
    description: "resume the most recent session directly",
    category: "session",
    handler: () => ({ kind: "resumeLast" }),
  },
  {
    name: "doctor",
    description: "diagnose config, credentials, and the local store",
    category: "system",
    handler: rt("doctor", "run"),
  },
  {
    name: "hooks",
    description: "browse lifecycle hooks, toggle built-ins, and inspect configuration",
    category: "system",
    handler: rt("hooks", "list"),
    subcommands: [
      { name: "list", description: "browse configured hooks", handler: rt("hooks", "list") },
      {
        name: "refresh",
        description: "reload hook configuration for the next agent context",
        handler: () => ({ kind: "reloadHooks" }),
      },
    ],
  },
  {
    name: "redo",
    description: "restore the state before the last rewind",
    category: "session",
    handler: () => ({ kind: "redo" }),
  },
  {
    name: "rewind",
    aliases: ["undo"],
    description: "restore files and/or conversation to an earlier checkpoint",
    category: "session",
    argumentHint: "[seq | apply [seq] | files [seq] | conversation [seq] | patch [id]]",
    handler: rewindRoot,
    subcommands: [
      {
        name: "apply",
        description: "restore both conversation and files",
        handler: (ctx) => rewindEffect(ctx, "both"),
      },
      {
        name: "files",
        description: "restore only the files",
        handler: (ctx) => rewindEffect(ctx, "files"),
      },
      {
        name: "conversation",
        description: "restore only the conversation",
        handler: (ctx) => rewindEffect(ctx, "conversation"),
      },
      {
        name: "patch",
        description: "restore unmodified files from a partial apply_patch failure",
        argumentHint: "[recovery-id]",
        handler: (ctx) => {
          const id = ctx.args.trim()
          return id ? { kind: "recoverPatch", recoveryId: id } : { kind: "recoverPatch" }
        },
      },
    ],
  },
  {
    name: "add-dir",
    description: "let the agent read an extra working directory",
    category: "config",
    argumentHint: "<path> | remove <path|index> | list",
    handler: (ctx) => ({ kind: "addDir", op: "add", arg: ctx.args }),
    subcommands: [
      {
        name: "list",
        description: "list the extra roots",
        handler: () => ({ kind: "addDir", op: "list", arg: "" }),
      },
      {
        name: "remove",
        description: "remove an extra root by path or index",
        handler: (ctx) => ({ kind: "addDir", op: "remove", arg: ctx.args }),
      },
    ],
  },
  {
    name: "permissions",
    aliases: ["allowed-tools"],
    description: "view or clear remembered tool approvals",
    category: "config",
    handler: rt("permissions", "list"),
    subcommands: [
      { name: "list", description: "list approvals", handler: rt("permissions", "list") },
      {
        name: "remove",
        description: "forget one always-allowed tool by name",
        argumentHint: "<tool>",
        handler: rt("permissions", "remove"),
      },
      {
        name: "clear",
        description: "forget every always-allowed tool",
        handler: rt("permissions", "clear"),
      },
    ],
  },
  {
    name: "init",
    description: "create or improve this project's AGENTS.md",
    category: "system",
    argumentHint: "[create | rewrite | preview | scaffold]",
    handler: rt("init", "run"),
    subcommands: [
      {
        name: "create",
        description: "regenerate the AGENTS.md template (confirm before overwrite)",
        handler: rt("init", "create"),
      },
      {
        name: "rewrite",
        description: "rewrite AGENTS.md with the current model (confirm before overwrite)",
        handler: rt("init", "rewrite"),
      },
      {
        name: "preview",
        description: "preview the current AGENTS.md",
        handler: rt("init", "preview"),
      },
      {
        name: "scaffold",
        description: "seed .cognia/instructions/*.md and an example subagent",
        handler: rt("init", "scaffold"),
      },
      {
        name: "apply",
        description: "apply the pending AGENTS.md change",
        hidden: true,
        handler: rt("init", "apply"),
      },
    ],
  },
  {
    name: "reload",
    description: "reload custom commands, skills/agents/file caches, and hooks",
    category: "system",
    handler: () => ({ kind: "reloadAll" }),
  },
  {
    name: "rename",
    description: "rename the current session",
    category: "session",
    argumentHint: "<title>",
    handler: (ctx) => {
      const title = ctx.args.trim()
      if (!title) return { kind: "notice", message: "Usage: /rename <title>" }
      return { kind: "renameSession", title }
    },
  },
  {
    name: "sandbox",
    description: "inspect or toggle OS sandboxing (status | on | off)",
    category: "config",
    argumentHint: "[status | on | off]",
    completeArg: enumCompleteArg(["status", "on", "off"] as const),
    handler: (ctx) => {
      const arg = ctx.args.trim().toLowerCase()
      if (!arg || arg === "status") return { kind: "sandboxControl", action: "status" }
      const toggled = parseBooleanToggle(arg, false)
      if (toggled !== null) return { kind: "sandboxControl", action: toggled ? "on" : "off" }
      return { kind: "notice", message: "Usage: /sandbox [status | on | off]" }
    },
  },
]
