/**
 * `cognia-agent completions <bash|zsh>`: a completion script for the shell.
 *
 * The script holds everything it offers, so a Tab press looks a line up in a
 * table and never starts the CLI. The table is projected from the sources the
 * CLI itself runs on: the command registry, the protocol index, the flag
 * contracts of `api` and `files`, and, for a command whose flags are only
 * written down in its help, that help.
 */

import { API_COMMANDS } from "../api/catalog"
import { ENUM_FLAGS } from "./api-command"
import { derivedGroups } from "./api-dispatch"
import { BOOLEAN_FLAGS, type FlagKind, type ParsedArgs } from "./args"
import { EXIT_OK, usageFailure } from "./errors"
import { COMMON_FLAGS, VERBS } from "./files-command"
import { apiFlagKinds, OUTPUT_FORMATS, type ApiSubcommand } from "./format"
import { COMMANDS } from "./known-commands"
import type { OutputSink } from "./output"

export const COMPLETIONS_HELP = `cognia-agent completions - complete commands, fields and values with Tab

Usage:
  cognia-agent completions bash > ~/.local/share/bash-completion/completions/cognia-agent
  cognia-agent completions zsh  > "\${fpath[1]}/_cognia-agent"

Start a new shell afterwards. zsh needs \`autoload -U compinit; compinit\` in
~/.zshrc. The script is a snapshot of this version's commands: write it again
after an upgrade.
`

/** What to offer once the words of `at` are typed. */
export interface CompletionRow {
  /** The lines this answers for, the command's own name left out. */
  at: string[]
  /** `--flag=` is a flag that takes a value, `--flag` one that does not. */
  words: string[]
  /** A list several rows share, written into the script once. */
  shared?: "names" | "call"
}

export interface CompletionTable {
  /** Every protocol command, for `api call|describe|schema`. */
  names: string[]
  /** The flags every derived command takes beside its own fields. */
  call: string[]
  rows: CompletionRow[]
}

/** The key a flag shared by every command has its values under. */
const ANYWHERE = "*"

/** A word that needs no quoting in either shell. The rest is left to the caller to type. */
const PLAIN_WORD = /^[\w@%+:,./=-]+$/

function flagWord(name: string, kind: FlagKind): string {
  return kind === "value" || kind === "number" ? `--${name}=` : `--${name}`
}

const flagWords = (kinds: Iterable<[string, FlagKind]>): string[] =>
  // `-o` is parsed as a flag named `o`; there is no `--o` to offer.
  [...kinds].filter(([name]) => name.length > 1).map(([name, kind]) => flagWord(name, kind))

/** The flags a help text names, read as the argument parser reads them. */
export function flagsInHelp(help: string): string[] {
  const names = new Set([...help.matchAll(/(?<![\w-])--([a-z][a-z-]*)/g)].map((match) => match[1]!))
  return [...names].map((name) => flagWord(name, BOOLEAN_FLAGS.has(name) ? "switch" : "value"))
}

/** Rows for verbs of one word or more: each leads to its next words and its flags. */
function verbRows(
  command: string,
  verbs: readonly string[],
  flagsOf: (verb: string) => string[]
): CompletionRow[] {
  const next = new Map<string, Set<string>>([["", new Set()]])
  for (const verb of verbs) {
    const words = verb.split(" ")
    words.forEach((word, index) => {
      const before = words.slice(0, index).join(" ")
      next.set(before, (next.get(before) ?? new Set()).add(word))
    })
    if (!next.has(verb)) next.set(verb, new Set())
  }
  return [...next].map(([verb, following]) => ({
    at: [verb ? `${command} ${verb}` : command],
    words: [...following, ...flagsOf(verb)],
  }))
}

export async function completionTable(
  helpOf: (command: string) => Promise<string>
): Promise<CompletionTable> {
  const groups = derivedGroups()
  const rows: CompletionRow[] = [
    { at: [""], words: [...Object.keys(COMMANDS), ...groups, "--help", "--version"] },
    ...Object.entries({ ...ENUM_FLAGS, format: OUTPUT_FORMATS }).map(([flag, values]) => ({
      at: [`${ANYWHERE} --${flag}`],
      words: [...values],
    })),
  ]

  for (const [command, { verbs = [] }] of Object.entries(COMMANDS)) {
    if (command === "api") {
      const reading: ApiSubcommand[] = ["call", "describe", "schema"]
      for (const row of verbRows(command, verbs, () => [])) {
        const sub = row.at[0]!.split(" ")[1] as ApiSubcommand | undefined
        rows.push({
          at: row.at,
          words: [...row.words, ...(sub ? flagWords(apiFlagKinds(sub)) : ["--help"])],
          ...(sub && reading.includes(sub) ? { shared: "names" as const } : {}),
        })
      }
    } else if (command === "files") {
      const common = flagWords(Object.entries(COMMON_FLAGS))
      const own = Object.keys(VERBS)
      rows.push(
        ...verbRows(command, [...own, "host"], (verb) => [
          ...flagWords(Object.entries(VERBS[verb]?.flags ?? {})),
          ...common,
        ])
      )
    } else {
      const flags = flagsInHelp(await helpOf(command))
      rows.push(...verbRows(command, verbs, () => flags))
    }
  }

  // The Host's own files library answers under `files host <action>`.
  const spelled = new Map([
    ...groups.map((group) => [group, group] as const),
    ["files", "files host"],
  ])
  for (const [group, at] of spelled) {
    const actions = API_COMMANDS.filter((entry) => entry.group === group && entry.action)
    const words = actions.map((entry) => entry.action)
    const row = rows.find((candidate) => candidate.at[0] === at)
    if (row) row.words = [...words, "--help"]
    else rows.push({ at: [at], words: [...words, "--help"] })
  }
  for (const entry of API_COMMANDS) {
    const group = spelled.get(entry.group)
    const at = [
      `api call ${entry.name}`,
      ...(group ? [[group, entry.action].filter(Boolean).join(" ")] : []),
    ]
    const fields = entry.flags.filter((flag) => flag.flag)
    // A yes-or-no field may stand alone, and reads the word after it when there is one.
    const words = fields.map((flag) =>
      flagWord(flag.flag, flag.type === "boolean" ? "switch" : "value")
    )
    const bare = rows.find((row) => at.includes(row.at[0]!))
    if (bare) bare.words = [...new Set([...bare.words, ...words])]
    else rows.push({ at, words, shared: "call" })
    for (const flag of fields) {
      const values = (flag.enum ?? []).map(String).filter((value) => PLAIN_WORD.test(value))
      if (values.length > 0)
        rows.push({ at: at.map((line) => `${line} --${flag.flag}`), words: values })
    }
  }

  return {
    names: API_COMMANDS.map((entry) => entry.name),
    call: flagWords(apiFlagKinds("call")),
    rows,
  }
}

/** The table as one shell function, in the syntax bash and zsh have in common. */
function tableScript(table: CompletionTable): string {
  const cases = table.rows.map(({ at, words, shared }) => {
    const more = shared ? ` $_cognia_agent_${shared}` : ""
    return `    ${at.map((line) => `'${line}'`).join("|")}) REPLY="${words.join(" ")}${more}" ;;`
  })
  return `_cognia_agent_names='${table.names.join(" ")}'
_cognia_agent_call='${table.call.join(" ")}'

# Sets REPLY to what may follow the words in $1; fails when they lead nowhere.
_cognia_agent_words() {
  case "$1" in
${cases.join("\n")}
    *) return 1 ;;
  esac
}
`
}

/**
 * Walks the words before the cursor. `at` is as far as the table follows them,
 * `known` what that line offers, `pending` a flag still waiting for its value.
 * The words after a bare `--` belong to another program: `passthrough` ends there.
 */
const walk = (passthrough: string): string => `  _cognia_agent_words ""
  known=" $REPLY "
  for word in "\${before[@]}"; do
    case "$word" in
      =) continue ;;
      --) ${passthrough} ;;
      -*)
        pending=""
        case "$known" in *" $word= "*) pending="$word" ;; esac
        continue ;;
    esac
    if [ -n "$pending" ]; then
      pending=""
    elif _cognia_agent_words "\${at:+$at }$word"; then
      at="\${at:+$at }$word"
      known=" $REPLY "
    fi
  done`

function bashScript(table: CompletionTable): string {
  return `# bash completion for cognia-agent. Written by \`cognia-agent completions bash\`.
${tableScript(table)}
_cognia_agent() {
  local cur="\${COMP_WORDS[COMP_CWORD]}" at="" pending="" known word REPLY
  local offer=()
  local before=("\${COMP_WORDS[@]:1:COMP_CWORD-1}")
  COMPREPLY=()
${walk("return 0")}
  # Readline splits --flag=value at the sign.
  [ "$cur" = "=" ] && cur=""
  if [ -n "$pending" ]; then
    _cognia_agent_words "\${at:+$at }$pending" || _cognia_agent_words "* $pending" || return 0
    offer=("$REPLY")
  else
    for word in $known; do
      case "$cur" in
        -*) [ "\${word#-}" != "$word" ] || continue ;;
        *) [ "\${word#-}" = "$word" ] || continue ;;
      esac
      offer+=("\${word%=}")
    done
  fi
  COMPREPLY=($(compgen -W "\${offer[*]}" -- "$cur"))
}
# With nothing to offer, readline completes file names.
complete -o default -F _cognia_agent cognia-agent
`
}

function zshScript(table: CompletionTable): string {
  return `#compdef cognia-agent
# zsh completion for cognia-agent. Written by \`cognia-agent completions zsh\`.
${tableScript(table)}
_cognia-agent() {
  emulate -L zsh
  local cur="\${words[CURRENT]}" at="" pending="" known word REPLY
  local -a before offer
  before=("\${(@)words[2,CURRENT-1]}")
${walk("_files; return")}
  if [[ "$cur" == --*=* ]]; then
    pending="\${cur%%=*}"
    compset -P '*='
  fi
  if [[ -n "$pending" ]]; then
    if _cognia_agent_words "\${at:+$at }$pending" || _cognia_agent_words "* $pending"; then
      compadd -- \${=REPLY}
    else
      _files
    fi
    return
  fi
  offer=(\${=known})
  if [[ "$cur" == -* ]]; then
    offer=(\${(M)offer:#-*})
  else
    offer=(\${offer:#-*})
  fi
  if (( \${#offer} )); then
    compadd -- \${offer%=}
  else
    _files
  fi
}

# Loaded from fpath, this file is the function's own first call.
if [ "\${funcstack[1]}" = "_cognia-agent" ]; then
  _cognia-agent "$@"
else
  compdef _cognia-agent cognia-agent
fi
`
}

export const COMPLETION_SHELLS = { bash: bashScript, zsh: zshScript } as const

export interface CompletionsDeps {
  out: OutputSink
  /** The text `cognia-agent <command> --help` prints. */
  helpOf: (command: string) => Promise<string>
}

export async function completionsCommand(args: ParsedArgs, deps: CompletionsDeps): Promise<number> {
  const [shell, ...surplus] = args.positionals
  if (args.help) {
    deps.out.write(COMPLETIONS_HELP)
    return EXIT_OK
  }
  if (!shell || surplus.length > 0 || !Object.hasOwn(COMPLETION_SHELLS, shell))
    return usageFailure(
      deps.out,
      `completions takes one shell: ${Object.keys(COMPLETION_SHELLS).join(" or ")}`,
      ["cognia-agent completions --help"]
    )
  const table = await completionTable(deps.helpOf)
  deps.out.write(COMPLETION_SHELLS[shell as keyof typeof COMPLETION_SHELLS](table))
  return EXIT_OK
}
