/**
 * The commands a spoken yes may allow (ADR-0290 §6): the ones that look at the
 * work in the folder, test it, check it or commit it. A closed list on top of
 * the command check, whose "low risk" also covers what runs any code, reads a
 * secret or cannot be undone. Pure rules. Whatever they do not know needs a click.
 */

import {
  splitCommandSegments,
  type CommandSegment,
} from "@cognia/plugin-contract/lib/claude/permissions/command-parse"
import { isSensitivePath } from "@/lib/files/sensitive-paths"

const READS: ReadonlySet<string> = new Set([
  "cat",
  "du",
  "echo",
  "grep",
  "head",
  "ls",
  "pwd",
  "rg",
  "stat",
  "tail",
  "wc",
  "which",
])
const CHECKS: ReadonlySet<string> = new Set([
  "biome",
  "eslint",
  "flake8",
  "gofmt",
  "golangci-lint",
  "jest",
  "mypy",
  "oxlint",
  "prettier",
  "pylint",
  "pytest",
  "rspec",
  "ruff",
  "rustfmt",
  "tox",
  "tsc",
  "vitest",
])
/** Programs that do many things, and the ones that count. */
const PARTS: Readonly<Record<string, ReadonlySet<string>>> = {
  cargo: new Set(["build", "check", "clippy", "fmt", "nextest", "test"]),
  deno: new Set(["check", "fmt", "lint", "test"]),
  dotnet: new Set(["build", "test"]),
  git: new Set([
    "add",
    "blame",
    "branch",
    "commit",
    "diff",
    "log",
    "ls-files",
    "rev-parse",
    "show",
    "status",
  ]),
  go: new Set(["build", "fmt", "test", "vet"]),
  playwright: new Set(["test"]),
  swift: new Set(["build", "test"]),
}
const PACKAGE_MANAGERS: ReadonlySet<string> = new Set(["bun", "npm", "pnpm", "yarn"])
const PACKAGE_RUNNERS: ReadonlySet<string> = new Set(["bunx", "npx", "pnpx"])
const PYTHONS: ReadonlySet<string> = new Set(["python", "python3"])

/** What a script of the project is for, by its name: `test:e2e`, `lint`, `type-check`. */
const SCRIPT = /^(test|lint|typecheck|type|types|tsc|check|build|format|fmt|jest|vitest|eslint)$/
const SCRIPT_REACHES_OUT =
  /^(clean|delete|deploy|drop|install|migrate|publish|push|release|remove|reset|seed|send|sync|upload)$/

/** A flag that writes elsewhere, runs another program, or skips a safeguard. */
const FLAG_NEEDS_CLICK: Readonly<Record<string, RegExp>> = {
  cargo: /^--config/,
  git: /^--(am|ex|forc|no-v|ou|textc)/,
  go: /^--?(exec|toolexec)/,
  // What the plain search leaves out is where the secrets are.
  grep: /^-[^-]*[rRd]|^--(de|di|rec)/,
  rg: /^-[^-]*[.u]|^--(hid|no-ig|pre|unr)/,
}
const GIT_SHORT_FLAG: Readonly<Record<string, RegExp>> = {
  add: /^-[a-zA-Z]*f/,
  commit: /^-[a-zA-Z]*n/,
}
/** `git branch` lists with these, and creates, moves or deletes with the rest. */
const GIT_BRANCH_LISTS = /^(-[arv]+|--(all|list|remotes|show-current|verbose))$/

/** Written outside quotes, the shell makes something else of these than what is read out. */
const EXPANDS = /[*?[\]{}]|(^|\s)~/
/** These are active inside double quotes too, and a backslash hides a name. */
const HIDES = /[$`\\]/
const withoutQuoted = (raw: string) => raw.replace(/'[^']*'|"[^"]*"/g, "")

/** Whether a path stays in the folder the work is in, by its spelling. */
export function staysInFolder(path: string, folder: string | undefined): boolean {
  if (path.startsWith("~") || path.split(/[\\/]/).includes("..")) return false
  if (!/^([a-zA-Z]:)?[\\/]/.test(path)) return true
  if (!folder) return false
  const plain = (value: string) => value.replace(/\\/g, "/").replace(/\/+$/, "")
  return `${plain(path)}/`.startsWith(`${plain(folder)}/`)
}

/** Whether a path, as a file or as a folder, is one that holds secrets. */
export function namesSecret(path: string): boolean {
  return isSensitivePath(path) || isSensitivePath(`${path}/file`)
}

function argumentIsOrdinary(argument: string, folder: string): boolean {
  // `--config=path`, `HEAD:path` and `-fpath` name a path as well.
  const named = [argument, ...argument.split(/[=:,]/)]
  if (/^-[^-]/.test(argument)) named.push(argument.slice(2))
  return named.every((path) => staysInFolder(path, folder) && !namesSecret(path))
}

function isKnownProgram(head: string, args: readonly string[]): boolean {
  if (args.some((argument) => FLAG_NEEDS_CLICK[head]?.test(argument))) return false
  if (READS.has(head) || CHECKS.has(head)) return true
  const [first = "", ...rest] = args
  // Alone or with "-" it goes somewhere the command does not name.
  if (head === "cd") return first !== "" && first !== "-"
  if (head === "git") {
    if (rest.some((argument) => GIT_SHORT_FLAG[first]?.test(argument))) return false
    if (first === "branch") return rest.every((argument) => GIT_BRANCH_LISTS.test(argument))
  }
  if (PARTS[head]) return PARTS[head].has(first)
  if (PYTHONS.has(head)) return first === "-m" && CHECKS.has(rest[0] ?? "")
  if (PACKAGE_RUNNERS.has(head)) {
    const [program = "", ...own] = first === "-y" || first === "--yes" ? rest : args
    return isKnownProgram(program, own)
  }
  if (!PACKAGE_MANAGERS.has(head)) return false
  if (first === "exec") return isKnownProgram(rest[0] ?? "", rest.slice(1))
  const words = (first === "run" ? (rest[0] ?? "") : first).split(/[:._-]/)
  return SCRIPT.test(words[0]) && !words.some((word) => SCRIPT_REACHES_OUT.test(word))
}

function isOrdinarySegment({ head, raw, args, redirects }: CommandSegment, folder: string) {
  return (
    // As it is written: no path to another program of that name, and no variables set for it.
    (raw === head || raw.startsWith(`${head} `)) &&
    !EXPANDS.test(withoutQuoted(raw)) &&
    redirects.every(
      ({ duplicatesDescriptor, target }) => duplicatesDescriptor || target === "/dev/null"
    ) &&
    args.every((argument) => argumentIsOrdinary(argument, folder)) &&
    isKnownProgram(head, args)
  )
}

/** Whether every part of a command, run in `folder`, is one a spoken yes may allow. */
export function commandAllowedByVoice(command: string, folder: string): boolean {
  if (HIDES.test(command)) return false
  const segments = splitCommandSegments(command)
  return segments.length > 0 && segments.every((segment) => isOrdinarySegment(segment, folder))
}
