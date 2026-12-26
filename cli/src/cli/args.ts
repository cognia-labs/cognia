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

function toParsedArgs(
  positionals: string[],
  flags: Record<string, string | boolean>,
  rest: string[]
): ParsedArgs {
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

function flagOf(token: string): { name: string; inlineValue?: string } {
  const { name, inlineValue } = normalizeFlagName(token)
  return {
    name: token.startsWith("--") ? name : (SHORT_ALIAS[name] ?? name),
    ...(inlineValue === undefined ? {} : { inlineValue }),
  }
}

/** Whether a token opens a flag; a lone `-` is a value (standard input). */
function opensFlag(token: string): boolean {
  return token.startsWith("-") && token !== "-"
}

/**
 * The parse that picks the command. It knows no command's own flags, so it
 * guesses how each unknown one reads its value and refuses nothing. A command
 * that must not act on a mistyped line parses again with
 * {@link parseCommandArgv}.
 */
export function parseArgv(argv: string[]): ParsedArgs {
  const flags: Record<string, string | boolean> = {}
  const positionals: string[] = []
  const rest: string[] = []

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    // `--` stops flag parsing; everything after goes to `rest` verbatim.
    if (token === "--") {
      rest.push(...argv.slice(i + 1))
      break
    }
    if (!opensFlag(token)) {
      positionals.push(token)
      continue
    }
    const { name, inlineValue } = flagOf(token)
    if (BOOLEAN_FLAGS.has(name)) {
      flags[name] = inlineValue ?? true
      continue
    }
    if (inlineValue !== undefined) {
      flags[name] = inlineValue
      continue
    }
    const next = argv[i + 1]
    if (next !== undefined && !opensFlag(next)) {
      flags[name] = next
      i++
    } else {
      // Value flag with no value → treat as boolean true (e.g. trailing).
      flags[name] = true
    }
  }

  return toParsedArgs(positionals, flags, rest)
}

/** How one flag of a command reads what follows it. */
export type FlagKind =
  /** Present or absent. Never reads the next token. */
  | "switch"
  /** A true/false (or null) field of a request. Bare means true. */
  | "boolean"
  /** A number, so a leading minus is its sign and not the next flag. */
  | "number"
  /** Needs a value. */
  | "value"

/** The command line one command takes. */
export interface ArgvContract {
  flags: ReadonlyMap<string, FlagKind>
  /** How many words the line may hold, the command's own name included. */
  maxWords: number
}

export interface CommandArgs extends ParsedArgs {
  /** Flags the contract does not name. Their values are guessed as in {@link parseArgv}. */
  unknown: string[]
  /** What makes the line unusable. */
  problems: ArgProblem[]
}

export type ArgProblem =
  | { kind: "missing-value"; flag: string }
  | { kind: "takes-no-value"; flag: string; value: string }
  | { kind: "surplus"; words: string[] }

/** One sentence for a problem, for the commands that speak English only. */
export function describeArgProblem(problem: ArgProblem): string {
  switch (problem.kind) {
    case "missing-value":
      return `--${problem.flag} needs a value (write --${problem.flag}=<value> for one that starts with "-")`
    case "takes-no-value":
      return `--${problem.flag} takes no value, got "${problem.value}"`
    case "surplus":
      return `unexpected argument: ${problem.words.map((word) => `"${word}"`).join(", ")}`
  }
}

const NUMERIC_VALUE = /^-(\d|\.\d)/

/**
 * Parse a line by the contract of the command it names, and report what the
 * contract does not allow. A command acts only on a line with no `problems`:
 * dropping a surplus word or reading a flag without its value as absent turns
 * the call into a different one (`--muted 0` into `--muted`, `restore --id`
 * into "restore the newest").
 */
export function parseCommandArgv(argv: readonly string[], contract: ArgvContract): CommandArgs {
  const flags: Record<string, string | boolean> = {}
  const positionals: string[] = []
  const rest: string[] = []
  const unknown: string[] = []
  const problems: ArgProblem[] = []

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (token === "--") {
      rest.push(...argv.slice(i + 1))
      break
    }
    if (!opensFlag(token)) {
      positionals.push(token)
      continue
    }
    const { name, inlineValue } = flagOf(token)
    const kind = contract.flags.get(name)
    if (!kind) unknown.push(name)
    const next = argv[i + 1]
    const nextIsValue =
      next !== undefined && (!opensFlag(next) || (kind === "number" && NUMERIC_VALUE.test(next)))

    if (kind === "switch") {
      if (inlineValue === undefined || inlineValue === "true") flags[name] = true
      else if (inlineValue === "false") flags[name] = false
      else problems.push({ kind: "takes-no-value", flag: name, value: inlineValue })
    } else if (inlineValue !== undefined) {
      flags[name] = inlineValue
    } else if (nextIsValue) {
      flags[name] = next
      i++
    } else if (kind === "value" || kind === "number") {
      problems.push({ kind: "missing-value", flag: name })
    } else {
      flags[name] = true
    }
  }

  const surplus = [...positionals.slice(contract.maxWords), ...rest]
  if (surplus.length > 0) problems.push({ kind: "surplus", words: surplus })
  return { ...toParsedArgs(positionals, flags, rest), unknown, problems }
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

/**
 * Read a limit the user typed, or undefined when the flag is absent.
 *
 * A limit that is there but cannot be read is refused rather than ignored:
 * the default would run the command without the bound that was asked for. The
 * caller reports the error as a usage error, before anything starts.
 */
export function limitFlag(
  args: ParsedArgs,
  name: string,
  options: { integer?: boolean; allowZero?: boolean } = {}
): number | undefined {
  const raw = args.flags[name]
  if (raw === undefined) return undefined
  const value = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : Number.NaN
  const readable = options.integer ? Number.isSafeInteger(value) : Number.isFinite(value)
  if (readable && (value > 0 || (options.allowZero === true && value === 0))) return value
  const kind = options.integer ? "a whole number" : "a number"
  const range = options.allowZero ? "of 0 or more" : "greater than 0"
  throw new Error(
    typeof raw === "string"
      ? `--${name} needs ${kind} ${range}, got "${raw}"`
      : `--${name} needs a value`
  )
}
