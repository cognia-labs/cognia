/**
 * Minimal, dependency-free argv parser for the agent CLI.
 *
 * Grammar: `cognia-agent [command] [subcommand] [positionals…] [--flags]`.
 * Boolean flags (see {@link BOOLEAN_FLAGS}) take no value; every other `--flag`
 * consumes the next token (or uses `--flag=value`). Short aliases: `-h`, `-v`,
 * `-y`. Pure + exported so parsing unit-tests without spawning a process.
 */

export interface ParsedArgs {
  /** First positional — `run` | `auth` | `config` | undefined. */
  command?: string
  /** Second positional for grouped commands (`auth login`, `config set`). */
  subcommand?: string
  /** Remaining positionals (the prompt for `run`; key/value for `config`). */
  positionals: string[]
  /** Parsed flags; boolean flags are `true`, value flags carry their string. */
  flags: Record<string, string | boolean>
  /** Tokens after an explicit `--` separator — passed through verbatim. */
  rest: string[]
  help: boolean
  version: boolean
}

/** Flags that never consume a following token. */
export const BOOLEAN_FLAGS = new Set([
  "yes",
  // `account-sync data --merge | --replace`.
  "merge",
  "replace",
  "json",
  // `worker settle` explicitly asserts the original executor has stopped.
  "executor-stopped",
  "no-session",
  "require-trusted-workspace",
  "help",
  "version",
  "handoff",
  "plugin-tools",
  // Headless one-shot trigger (no `run` keyword) — `cognia-agent -p "<prompt>"`.
  "print",
  // Dev: discover + load the repo's in-tree `plugins/<id>` as live disk plugins.
  "dev-plugins",
  // `chat --continue` — resume the most recent session at launch (never takes a
  // value; `--resume [id]` is the value-taking variant).
  "continue",
  // Launch with every approval gate disarmed (`permissionMode:
  // bypassPermissions`). `--dangerously-skip-permissions` is the Claude Code
  // spelling of the same switch; both are accepted so muscle memory works.
  "bypass",
  "dangerously-skip-permissions",
  // `sdk delete --confirm` gates an irreversible step and must never swallow
  // the next token.
  "confirm",
  // `x --verbose` — log proxy requests for debugging.
  "verbose",
  // `x --shared-home` / `--allow-remote-gateway` / `--codex-home-fallback`:
  // launch switches that must never swallow the next token (`--shared-home
  // --model x` would otherwise read `--model` as the home).
  "shared-home",
  "allow-remote-gateway",
  "codex-home-fallback",
  // `security scan --authorized` — the operator's assertion that they are
  // cleared to attack the target. Must never swallow the next token, or
  // `--authorized --target x` would consume the target as its value.
  "authorized",
  // `security --only-new` — gate on findings absent from the baseline.
  "only-new",
  // `provider balance|limits|probe --live` — the operator's confirmation that
  // a billed upstream read is wanted. Must never swallow the next token.
  "live",
  // `provider models --refresh` — bypass the cached inventory.
  "refresh",
  // `logto login --switch-account` — ask the issuer to authenticate again.
  "switch-account",
  // `logto login --rebind` — let another person take the account over.
  "rebind",
  // `logto login --device` — sign in with a code shown here and approved on
  // another device.
  "device",
  // `host remove --keep-on-host` — skip the host-side device revocation.
  "keep-on-host",
  // `--debug` — log the request/response envelope to stderr. Never takes a
  // value, so `--debug --format json` cannot swallow the format.
  "debug",
  // `api call --wait` — poll the operation receipt for a command the host
  // answered with 202 instead of a result.
  "wait",
  "all",
  "paginate",
  "strict-output",
  "output-schema",
  // `api schema --template` — print a fillable request body instead of calling.
  "template",
  // `host add --use` — make the new host active in the same step.
  "use",
  // `host add --local` — write ./.cognia/hosts.json instead of the CLI home.
  "local",
  // `eval routing --fake` — run the experiment against generated samples. The
  // counterpart of `--live`, and like it must never swallow the next token.
  "fake",
  // `prompts list --modified` — only the prompts with an override.
  "modified",
  // `worker daemon start --foreground --supervised|--detached` — the process a
  // login service, or `daemon start`, launched.
  "supervised",
  "detached",
  // `worker daemon start --foreground` — run in the foreground instead of detaching.
  "foreground",
])

/** Commands whose first extra positional is a subcommand, not free content. */
export const GROUPED_COMMANDS = new Set([
  "auth",
  "config",
  "logto",
  "account-sync",
  "lark",
  "eval",
  "durability",
  "sdk",
  "worker",
  "sync",
  "backend",
  "security",
  "provider",
  "api",
  "host",
  "prompts",
  "files",
  "update",
])

const SHORT_ALIAS: Record<string, string> = {
  h: "help",
  v: "version",
  y: "yes",
  p: "print",
  c: "continue",
  o: "output",
}

function normalizeFlagName(token: string): { name: string; inlineValue?: string } {
  const body = token.replace(/^--?/, "")
  const eq = body.indexOf("=")
  if (eq >= 0) return { name: body.slice(0, eq), inlineValue: body.slice(eq + 1) }
  return { name: body }
}

export interface ParseOptions {
  /**
   * Boolean flags that exist only for the command being parsed.
   *
   * The derived API commands each carry their own booleans, taken from the
   * generated request schemas. Appending those to {@link BOOLEAN_FLAGS} would
   * make one command's field change how every other command parses, so they
   * are passed in for a second parse once the command is known.
   */
  booleanFlags?: Iterable<string>
}

export function parseArgv(argv: string[], options: ParseOptions = {}): ParsedArgs {
  const flags: Record<string, string | boolean> = {}
  const positionals: string[] = []
  const rest: string[] = []
  const booleanFlags = options.booleanFlags
    ? new Set([...BOOLEAN_FLAGS, ...options.booleanFlags])
    : BOOLEAN_FLAGS

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    // `--` stops flag parsing; everything after goes to `rest` verbatim.
    if (token === "--") {
      rest.push(...argv.slice(i + 1))
      break
    }
    if (token.startsWith("-") && token !== "-") {
      const isShort = !token.startsWith("--")
      const { name: rawName, inlineValue } = normalizeFlagName(token)
      const name = isShort ? (SHORT_ALIAS[rawName] ?? rawName) : rawName
      if (booleanFlags.has(name)) {
        flags[name] = inlineValue ?? true
        if (
          inlineValue === undefined &&
          options.booleanFlags &&
          ["true", "false", "null"].includes(argv[i + 1])
        ) {
          flags[name] = argv[++i]
        }
        continue
      }
      if (inlineValue !== undefined) {
        flags[name] = inlineValue
        continue
      }
      const next = argv[i + 1]
      if (next !== undefined && !(next.startsWith("-") && next !== "-")) {
        flags[name] = next
        i++
      } else {
        // Value flag with no value → treat as boolean true (e.g. trailing).
        flags[name] = true
      }
      continue
    }
    positionals.push(token)
  }

  const command = positionals.shift()
  let subcommand: string | undefined
  if (command && GROUPED_COMMANDS.has(command)) {
    subcommand = positionals.shift()
  }

  return {
    command,
    subcommand,
    positionals,
    flags,
    rest,
    help: flags.help === true,
    version: flags.version === true,
  }
}

/** Read a string flag (value flags only); returns undefined when absent/boolean. */
export function stringFlag(args: ParsedArgs, name: string): string | undefined {
  const v = args.flags[name]
  return typeof v === "string" ? v : undefined
}

/**
 * The flags of `names` given with no value. The parser keeps a value flag
 * that ends the line, or is followed by another flag, as `true`, which
 * {@link stringFlag} reads as absent: a command must refuse it rather than
 * act as if the flag had not been passed.
 */
export function flagsMissingValues(args: ParsedArgs, names: readonly string[]): string[] {
  return names.filter((name) => args.flags[name] === true)
}

/** The flags that choose which Host a command talks to. */
export const HOST_SELECTION_FLAGS = ["host", "profile", "endpoint", "tenant"] as const

/** Read a boolean flag. */
export function boolFlag(args: ParsedArgs, name: string): boolean {
  return args.flags[name] === true
}

/** Read a numeric flag; returns undefined when absent, boolean, or non-finite. */
export function numberFlag(args: ParsedArgs, name: string): number | undefined {
  const v = args.flags[name]
  if (typeof v !== "string") return undefined
  const n = Number(v)
  return Number.isFinite(n) ? n : undefined
}
