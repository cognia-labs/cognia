/**
 * Interactive-command detector for the four one-shot-capture shell paths
 * (agent `bash` tool, GUI `!command`, TUI `!command`, and the sidecar mirror).
 *
 * None of those paths has a TTY, so a command that *needs* one (a REPL, an
 * editor, `ssh`, a `login` flow, `git rebase -i`, `psql`, `top`, …) either
 * reads EOF and fails or hangs until it is killed. This module answers one
 * question — *"would this command line block on a terminal it will not get?"* —
 * so callers can route it to a real PTY instead.
 *
 * It reuses the exported `splitCommandSegments` parser (quote/subshell/operator
 * aware) and keeps a small self-contained wrapper-peel (the reference wrapper
 * list is `command-safety.ts`'s private `WRAPPERS`; it is intentionally NOT
 * imported so this file never depends on the security-critical classifier and
 * stays symmetric with the sidecar `.mjs` mirror, which cannot import `lib/`).
 *
 * Bias: conservative. Unknown commands are non-interactive — only the
 * explicitly listed families are ever flagged, so a normal command is never
 * broken. A missed interactive command merely behaves as it does today.
 *
 * MIRROR: sidecar/src/policy/shell/interactive.ts is kept in sync
 * with this rule set.
 */

import {
  normalizeHead,
  splitCommandSegments,
} from "@cognia/plugin-contract/lib/claude/permissions/command-parse"

export interface InteractiveDetection {
  /** True when at least one segment would block on a TTY. */
  interactive: boolean
  /** The effective (wrapper-peeled) head that triggered the verdict. */
  head?: string
  /** Human-facing English explanation (log / model-facing). */
  reason: string
}

/**
 * Command wrappers whose real command is the first non-flag / non-assignment /
 * non-duration argument. Mirror of `command-safety.ts` `WRAPPERS`.
 */
const WRAPPERS = new Set([
  "sudo",
  "doas",
  "nohup",
  "env",
  "time",
  "timeout",
  "nice",
  "ionice",
  "command",
  "builtin",
  "exec",
  "watch",
  "stdbuf",
  "xargs",
])

/** Peel privilege/util wrappers to the effective `{head, args}` (depth ≤ 3). */
function peelWrappers(head: string, args: string[], depth = 0): { head: string; args: string[] } {
  if (depth < 3 && WRAPPERS.has(head)) {
    for (let i = 0; i < args.length; i++) {
      const a = args[i]
      if (a.startsWith("-")) continue
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(a)) continue
      // timeout/watch/nice take a leading numeric/duration arg.
      if (/^\d+[smhd]?$/.test(a)) continue
      return peelWrappers(normalizeHead(a), args.slice(i + 1), depth + 1)
    }
  }
  return { head, args }
}

interface FlagSpec {
  /** Single-character short flag, e.g. "m" — matched case-sensitively inside a
   * `-` cluster so `-am` and `-mMSG` both satisfy `{short:"m"}`. */
  short?: string
  /** Long flag name without dashes, e.g. "message" — matches `--message` and
   * `--message=x`. */
  long?: string
}

/** Non-flag argument tokens (positionals). */
function positionalArgs(args: string[]): string[] {
  return args.filter((a) => !a.startsWith("-"))
}

/** Whether a flag is present, honoring `--long`, `--long=v`, and `-xy` clusters. */
function hasFlag(args: string[], spec: FlagSpec): boolean {
  const { short, long } = spec
  for (const a of args) {
    if (long && (a === `--${long}` || a.startsWith(`--${long}=`))) return true
    // Short flags live in a single-dash cluster (`-it`, `-am`, `-mMSG`).
    if (short && a.length >= 2 && a[0] === "-" && a[1] !== "-" && a.slice(1).includes(short)) {
      return true
    }
  }
  return false
}

function hasAnyFlag(args: string[], specs: FlagSpec[]): boolean {
  return specs.some((s) => hasFlag(args, s))
}

const EDITORS = new Set([
  "vi",
  "vim",
  "nvim",
  "nano",
  "emacs",
  "pico",
  "ed",
  "micro",
  "hx",
  "helix",
])
const PAGERS = new Set([
  "top",
  "htop",
  "btop",
  "glances",
  "less",
  "more",
  "man",
  "lazygit",
  "tig",
  "fzf",
  "tmux",
  "screen",
  "ncdu",
  "ranger",
  "lf",
  "yazi",
  "k9s",
  "mc",
])
const SHELLS = new Set(["sh", "bash", "zsh", "fish", "ksh", "tcsh", "csh", "dash"])
const REPLS = new Set([
  "python",
  "python3",
  "node",
  "irb",
  "ruby",
  "php",
  "lua",
  "deno",
  "bun",
  "r",
  "iex",
  "ghci",
])
const DB_HEADS = new Set(["psql", "mysql", "sqlite3", "mongosh", "mongo", "redis-cli"])
/** DB heads where a positional arg is an inline command / SQL, not a DB name. */
const DB_POSITIONAL_IS_CMD = new Set(["sqlite3", "redis-cli"])
const REMOTE = new Set(["ssh", "sftp", "telnet", "ftp"])
const CONTAINER = new Set(["docker", "podman", "kubectl"])

/** Flags that give a REPL something to do instead of dropping to a prompt. */
const REPL_ACTION_FLAGS: FlagSpec[] = [
  { short: "c" },
  { short: "e" },
  { long: "eval" },
  { short: "m" },
  { long: "version" },
  { short: "v" },
  { short: "V" },
  { long: "help" },
  { short: "h" },
  { long: "check" },
]

/** Flags that hand a DB client a command to run instead of an interactive shell. */
const DB_CMD_FLAGS: FlagSpec[] = [
  { short: "c" },
  { short: "e" },
  { long: "eval" },
  { long: "command" },
  { long: "execute" },
]

/** Flags that make a `login`/`configure` flow non-interactive. */
const LOGIN_NONINTERACTIVE_FLAGS: FlagSpec[] = [
  { long: "token" },
  { long: "password-stdin" },
  { long: "service-principal" },
  { long: "no-input" },
  { long: "non-interactive" },
]

/** ssh short flags that consume the following token as their value. */
const SSH_VALUE_FLAGS = new Set([
  "p",
  "i",
  "l",
  "o",
  "F",
  "b",
  "c",
  "e",
  "m",
  "O",
  "R",
  "L",
  "D",
  "W",
  "w",
  "S",
  "J",
])

/** Count host/command positionals for an ssh-family invocation, skipping the
 * value token consumed by a trailing value-flag (`-p 22 host` → 1 positional). */
function countRemotePositionals(args: string[]): number {
  let count = 0
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a.startsWith("--")) continue
    if (a.startsWith("-") && a.length >= 2) {
      const last = a[a.length - 1]
      const nextIsValue = i + 1 < args.length && !args[i + 1].startsWith("-")
      // Only a bare `-p` (or an all-letter cluster ending in a value flag)
      // consumes the next token; `-p22` carries its value attached.
      const bareValueFlag = a.length === 2 || /^-[A-Za-z]+$/.test(a)
      if (SSH_VALUE_FLAGS.has(last) && nextIsValue && bareValueFlag) i++
      continue
    }
    count++
  }
  return count
}

function classifyLogin(head: string, args: string[]): InteractiveDetection | null {
  const positional = positionalArgs(args)
  const sub = positional[0]
  const sub2 = positional[1]
  if (hasAnyFlag(args, LOGIN_NONINTERACTIVE_FLAGS)) return null
  let hit = false
  switch (head) {
    case "npm":
    case "pnpm":
    case "yarn":
      hit = sub === "login" || sub === "adduser"
      break
    case "gh":
    case "gcloud":
      hit = sub === "auth" && sub2 === "login"
      break
    case "docker":
      hit = sub === "login"
      break
    case "aws":
      hit = sub === "configure" && sub2 === undefined
      break
    case "heroku":
    case "vercel":
    case "az":
    case "firebase":
    case "netlify":
      hit = sub === "login"
      break
    default:
      return null
  }
  if (!hit) return null
  return { interactive: true, head, reason: `${head} ${sub} prompts for credentials on a TTY` }
}

function classifyGit(args: string[]): InteractiveDetection | null {
  const sub = positionalArgs(args)[0]
  let hit = false
  let why = ""
  if (sub === "rebase" && hasAnyFlag(args, [{ short: "i" }, { long: "interactive" }])) {
    hit = true
    why = "git rebase -i opens an editor"
  } else if (
    sub === "add" &&
    hasAnyFlag(args, [{ short: "i" }, { short: "p" }, { long: "interactive" }, { long: "patch" }])
  ) {
    hit = true
    why = "git add -i/-p is interactive"
  } else if (sub === "config" && hasAnyFlag(args, [{ short: "e" }, { long: "edit" }])) {
    hit = true
    why = "git config --edit opens an editor"
  } else if (
    sub === "commit" &&
    !hasAnyFlag(args, [
      { short: "m" },
      { long: "message" },
      { short: "F" },
      { long: "file" },
      { short: "C" },
      { long: "reuse-message" },
      { long: "no-edit" },
    ])
  ) {
    hit = true
    why = "git commit with no message opens an editor"
  }
  if (!hit) return null
  return { interactive: true, head: "git", reason: why }
}

function classifyPassphrase(head: string, args: string[]): InteractiveDetection | null {
  switch (head) {
    case "passwd":
    case "su":
      return { interactive: true, head, reason: `${head} prompts for a password on a TTY` }
    case "ssh-keygen":
      if (hasFlag(args, { short: "N" })) return null
      return { interactive: true, head, reason: "ssh-keygen prompts for a passphrase" }
    case "ssh-add":
      if (hasAnyFlag(args, [{ short: "l" }, { short: "L" }, { short: "D" }, { short: "d" }])) {
        return null
      }
      return { interactive: true, head, reason: "ssh-add prompts for a key passphrase" }
    case "gpg":
      if (
        hasAnyFlag(args, [
          { long: "gen-key" },
          { long: "full-generate-key" },
          { long: "generate-key" },
          { long: "edit-key" },
        ])
      ) {
        return { interactive: true, head, reason: "gpg key generation/editing is interactive" }
      }
      return null
    default:
      return null
  }
}

function classifyContainer(head: string, args: string[]): InteractiveDetection | null {
  const sub = positionalArgs(args)[0]
  const relevant =
    head === "kubectl"
      ? sub === "exec" || sub === "run" || sub === "attach"
      : sub === "run" || sub === "exec"
  if (!relevant) return null
  const i = hasFlag(args, { short: "i", long: "interactive" })
  const t = hasFlag(args, { short: "t", long: "tty" })
  if (i && t) {
    return { interactive: true, head, reason: `${head} ${sub} -it attaches an interactive TTY` }
  }
  return null
}

function classifyRemote(head: string, args: string[]): InteractiveDetection | null {
  const positionals = countRemotePositionals(args)
  // ssh/sftp: a single positional is the host (a trailing command is not
  // interactive). telnet/ftp: any host is an interactive session (a second
  // positional is a port, not a command).
  const isInteractive = head === "ssh" || head === "sftp" ? positionals === 1 : positionals >= 1
  if (!isInteractive) return null
  return { interactive: true, head, reason: `${head} to a host opens an interactive session` }
}

/** Classify one already-peeled `{head, args}`. Returns null when not interactive. */
function classifySegment(head: string, args: string[]): InteractiveDetection | null {
  if (EDITORS.has(head)) {
    return { interactive: true, head, reason: `${head} is a full-screen editor` }
  }
  if (PAGERS.has(head)) {
    return { interactive: true, head, reason: `${head} is a pager / full-screen program` }
  }
  if (SHELLS.has(head)) {
    // Bare interactive shell (`zsh`, `bash`, `fish`) with no script or `-c` flag (P42).
    const disqualified = positionalArgs(args).length > 0 || hasAnyFlag(args, REPL_ACTION_FLAGS)
    if (!disqualified) {
      return {
        interactive: true,
        head,
        reason: `${head} with no script or -c starts an interactive shell`,
      }
    }
    return null
  }
  if (REPLS.has(head)) {
    const disqualified = positionalArgs(args).length > 0 || hasAnyFlag(args, REPL_ACTION_FLAGS)
    if (!disqualified) {
      return {
        interactive: true,
        head,
        reason: `${head} with no script starts an interactive REPL`,
      }
    }
    return null
  }
  if (DB_HEADS.has(head)) {
    if (hasAnyFlag(args, DB_CMD_FLAGS)) return null
    if (DB_POSITIONAL_IS_CMD.has(head)) {
      const threshold = head === "sqlite3" ? 2 : 1
      if (positionalArgs(args).length >= threshold) return null
    }
    return { interactive: true, head, reason: `${head} opens an interactive database shell` }
  }
  const login = classifyLogin(head, args)
  if (login) return login
  if (head === "git") return classifyGit(args)
  if (REMOTE.has(head)) return classifyRemote(head, args)
  if (CONTAINER.has(head)) return classifyContainer(head, args)
  return classifyPassphrase(head, args)
}

/** One `<<WORD` / `<<-WORD` redirection opened on a line. */
interface HeredocOpen {
  word: string
  stripTabs: boolean
}

/**
 * The heredocs a single line opens, in order. Quote-aware, so a `<<` inside a
 * quoted string is not an operator; `<<<` (a here-string, no body) is skipped.
 * The delimiter's quotes and backslashes are removed, as the shell does.
 */
function heredocOpens(line: string): HeredocOpen[] {
  const opens: HeredocOpen[] = []
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (inSingle) {
      if (c === "'") inSingle = false
      continue
    }
    if (inDouble) {
      if (c === "\\") i++
      else if (c === '"') inDouble = false
      continue
    }
    if (c === "\\") {
      i++
      continue
    }
    if (c === "'") {
      inSingle = true
      continue
    }
    if (c === '"') {
      inDouble = true
      continue
    }
    if (c !== "<" || line[i + 1] !== "<") continue
    if (line[i + 2] === "<") {
      i += 2
      continue
    }
    let j = i + 2
    const stripTabs = line[j] === "-"
    if (stripTabs) j++
    while (line[j] === " " || line[j] === "\t") j++
    let word = ""
    let quote: string | null = null
    for (; j < line.length; j++) {
      const w = line[j] ?? ""
      if (quote) {
        if (w === quote) quote = null
        else word += w
        continue
      }
      if (w === "'" || w === '"') {
        quote = w
        continue
      }
      if (w === "\\") {
        word += line[j + 1] ?? ""
        j++
        continue
      }
      if (/[\s;|&<>()]/.test(w)) break
      word += w
    }
    if (word) opens.push({ word, stripTabs })
    i = j - 1
  }
  return opens
}

/**
 * Drop heredoc bodies — the lines between `<<WORD` and the closing `WORD` — so
 * the segmenter only sees executable lines. A body is data fed to stdin, not a
 * command: `cat > f <<'EOF'` followed by a line reading `node` must not look
 * like a bare `node` REPL. A heredoc whose terminator never appears (or a `<<`
 * that was really an arithmetic shift) leaves the command untouched, so the
 * fallback is the old over-flagging, never hiding a real command.
 */
function stripHeredocBodies(command: string): string {
  if (!command.includes("<<")) return command
  const lines = command.split("\n")
  const kept: string[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i] ?? ""
    kept.push(line)
    i++
    for (const { word, stripTabs } of heredocOpens(line)) {
      let end = i
      while (end < lines.length) {
        const body = (lines[end] ?? "").replace(/\r$/, "")
        if ((stripTabs ? body.replace(/^\t+/, "") : body) === word) break
        end++
      }
      if (end >= lines.length) return command
      i = end + 1
    }
  }
  return kept.join("\n")
}

/**
 * Inspect a raw segment for `sudo`/`doas` (including behind outer wrappers like
 * `env FOO=1 sudo ...`, `time sudo ...`, `nohup sudo ...`), scanning ONLY
 * `sudo`/`doas`'s own option prefix (never the inner command's flags like
 * `head -n 5`) and flagging `sudo -i`/`-s` interactive root shells (P42).
 */
function classifyPrivilegeEscalation(
  rawHead: string,
  rawArgs: string[]
): InteractiveDetection | null {
  const SUDO_VALUE_FLAGS = new Set(["u", "g", "p", "C", "T", "r", "t", "h", "U", "D", "R"])
  const DOAS_VALUE_FLAGS = new Set(["u", "C"])
  const OUTER_WRAPPERS = new Set(["env", "time", "nohup", "nice", "command", "builtin"])

  let head = rawHead
  let args = rawArgs
  for (let depth = 0; depth < 6 && OUTER_WRAPPERS.has(head); depth++) {
    let i = 0
    while (i < args.length) {
      const tok = args[i] ?? ""
      if (tok === "--") {
        i++
        break
      }
      if (head === "env" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
        i++
        continue
      }
      if (tok.startsWith("-")) {
        // `-u VAR` on `env` or `-n 10` on `nice` consumes the next token.
        if (
          ((head === "env" && tok === "-u") || (head === "nice" && tok === "-n")) &&
          i + 1 < args.length
        ) {
          i += 2
          continue
        }
        i++
        continue
      }
      break
    }
    if (i >= args.length) return null
    head = args[i]!
    args = args.slice(i + 1)
  }

  if (head !== "sudo" && head !== "doas") return null
  const valueFlags = head === "sudo" ? SUDO_VALUE_FLAGS : DOAS_VALUE_FLAGS
  const ownFlags: string[] = []
  let idx = 0
  while (idx < args.length) {
    const tok = args[idx] ?? ""
    if (tok === "--") {
      idx++
      break
    }
    if (!tok.startsWith("-") || tok === "-") break
    ownFlags.push(tok)
    if (
      !tok.startsWith("--") &&
      tok.length >= 2 &&
      valueFlags.has(tok[tok.length - 1]!) &&
      idx + 1 < args.length
    ) {
      idx += 2
      continue
    }
    idx++
  }

  const nonInteractive = hasAnyFlag(ownFlags, [{ short: "n" }, { long: "non-interactive" }])
  const interactiveShell =
    head === "sudo" &&
    hasAnyFlag(ownFlags, [{ short: "i" }, { long: "login" }, { short: "s" }, { long: "shell" }])
  if (interactiveShell) {
    return {
      interactive: true,
      head,
      reason: "sudo -i/-s launches an interactive root shell on a TTY",
    }
  }
  const hasInnerCommand = idx < args.length
  if (hasInnerCommand && !nonInteractive) {
    return {
      interactive: true,
      head,
      reason: `${head} without -n may prompt for a password on a TTY`,
    }
  }
  return null
}

/**
 * Decide whether a command line would block on a TTY. Any single segment being
 * interactive makes the whole line interactive.
 */
export function detectInteractiveCommand(command: string): InteractiveDetection {
  for (const seg of splitCommandSegments(stripHeredocBodies(command))) {
    const { head, args } = peelWrappers(seg.head, seg.args)
    const verdict = classifySegment(head, args)
    if (verdict?.interactive) return verdict
    const priv = classifyPrivilegeEscalation(seg.head, seg.args)
    if (priv?.interactive) return priv
  }
  return { interactive: false, reason: "no interactive command detected" }
}
