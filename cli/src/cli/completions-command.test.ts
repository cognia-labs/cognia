/**
 * @jest-environment node
 */
import { execFileSync, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { API_COMMANDS } from "../api/catalog"
import { parseArgv } from "./args"
import {
  COMPLETION_SHELLS,
  completionsCommand,
  COMPLETIONS_HELP,
  completionTable,
  flagsInHelp,
  type CompletionTable,
} from "./completions-command"
import { EXIT_OK, EXIT_USAGE } from "./errors"
import { main } from "./index"
import { COMMANDS } from "./known-commands"

async function helpOf(command: string): Promise<string> {
  let text = ""
  const write = (chunk: string) => (text += chunk)
  await main([command, "--help"], { out: { write, error: write, json: () => undefined } })
  return text
}

const hasShell = (shell: string) => spawnSync(shell, ["-c", "exit 0"]).status === 0

describe("completions", () => {
  let table: CompletionTable
  let dir: string
  const scripts: Record<string, string> = {}

  beforeAll(async () => {
    table = await completionTable(helpOf)
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "completions-"))
    for (const [shell, script] of Object.entries(COMPLETION_SHELLS)) {
      scripts[shell] = path.join(dir, `cognia-agent.${shell}`)
      fs.writeFileSync(scripts[shell]!, script(table))
    }
  })
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

  const at = (line: string) => {
    const row = table.rows.find((candidate) => candidate.at.includes(line))
    return row && [...row.words, ...(row.shared === "names" ? table.names : [])]
  }

  it("answers for every command, protocol group and protocol command", () => {
    for (const [command, { verbs = [] }] of Object.entries(COMMANDS)) {
      expect(at("")).toContain(command)
      for (const verb of verbs)
        expect([command, verb, at(`${command} ${verb}`)]).not.toContain(undefined)
    }
    for (const entry of API_COMMANDS) {
      expect(at("api call")).toContain(entry.name)
      expect([entry.name, at(`api call ${entry.name}`)]).not.toContain(undefined)
    }
    expect(at("plugin")).toContain("list")
    // Two rows for one line would hide the second.
    const lines = table.rows.flatMap((row) => row.at)
    expect(lines.filter((line, index) => lines.indexOf(line) !== index)).toEqual([])
  })

  it("holds nothing a shell would expand", () => {
    for (const row of table.rows) {
      for (const line of row.at) expect(line).toMatch(/^[\w* -]*$/)
      for (const word of row.words) expect(word).toMatch(/^[\w@%+:,./=-]+$/)
    }
  })

  it("lists every verb the command's own help names", async () => {
    for (const [command, { verbs = [] }] of Object.entries(COMMANDS)) {
      const help = await helpOf(command)
      for (const word of verbs.flatMap((verb) => verb.split(" ")))
        expect([command, word, help.includes(word)]).toEqual([command, word, true])
    }
  })

  it("reads the flags of a help text as the argument parser does", () => {
    expect(flagsInHelp("run [--model m] [--yes]\n  --model again, not-a--flag")).toEqual([
      "--model=",
      "--yes",
    ])
  })

  const CASES: Array<{ line: string[]; offers?: string[]; exactly?: string[] }> = [
    { line: ["plug"], exactly: ["plugin"] },
    { line: ["host", ""], offers: ["add", "login"] },
    { line: ["worker", "daemon", "st"], exactly: ["start", "stop", "status"] },
    { line: ["api", "call", "plugin_li"], exactly: ["plugin_list"] },
    { line: ["api", "list", "--risk", ""], exactly: ["low", "high", "critical"] },
    { line: ["adapter", "update-policy", "--default-m"], exactly: ["--default-mode"] },
    { line: ["adapter", "update-policy", "--id", "list", "--wai"], exactly: ["--wait"] },
    { line: ["files", "restore", "--"], offers: ["--id", "--to"] },
    { line: ["files", "host", "library-ge"], exactly: ["library-get"] },
    { line: ["run", "a prompt", "--max-t"], exactly: ["--max-turns"] },
    // A value nobody can guess is left to the shell's file names.
    { line: ["files", "restore", "--id", ""], exactly: [] },
    { line: ["x", "claude", "--", "--m"], exactly: [] },
  ]

  const check = (offered: string[], { offers, exactly }: (typeof CASES)[number]) => {
    if (exactly) expect(offered.sort()).toEqual([...exactly].sort())
    if (offers) expect(offered).toEqual(expect.arrayContaining(offers))
  }

  ;(hasShell("bash") ? it.each : it.skip.each)(CASES)("bash completes $line", (row) => {
    const probe = `source "$1"; shift; COMP_WORDS=(cognia-agent "$@"); COMP_CWORD=$#
      _cognia_agent; printf '%s\\n' "\${COMPREPLY[@]}"`
    const out = execFileSync("bash", ["-c", probe, "bash", scripts.bash!, ...row.line], {
      encoding: "utf8",
    })
    check(out.split("\n").filter(Boolean), row)
  })

  ;(hasShell("zsh") ? it.each : it.skip.each)(CASES)("zsh completes $line", (row) => {
    // The completion builtins only exist inside a Tab press, so they are stood in for.
    const probe = `compdef() { : }; _files() { : }; compset() { : }
      compadd() { shift; print -l -- \${(M)@:#\${cur}*} }
      source "$1"; shift; words=(cognia-agent "$@"); CURRENT=$#words; _cognia-agent`
    const out = execFileSync("zsh", ["-fc", probe, "zsh", scripts.zsh!, ...row.line], {
      encoding: "utf8",
    })
    check(out.split("\n").filter(Boolean), row)
  })

  it("bash completes the value of --flag=value, which readline splits", () => {
    if (!hasShell("bash")) return
    const probe = `source "$1"; COMP_WORDS=(cognia-agent api list --wire = i); COMP_CWORD=5
      _cognia_agent; printf '%s' "\${COMPREPLY[*]}"`
    expect(execFileSync("bash", ["-c", probe, "bash", scripts.bash!], { encoding: "utf8" })).toBe(
      "internal"
    )
  })
})

describe("completionsCommand", () => {
  const run = async (argv: string[]) => {
    let stdout = ""
    let stderr = ""
    const out = {
      write: (text: string) => (stdout += text),
      error: (text: string) => (stderr += text),
      json: () => undefined,
    }
    const code = await completionsCommand(parseArgv(["completions", ...argv]), {
      out,
      helpOf: async () => "",
    })
    return { code, stdout, stderr }
  }

  it("prints the script of the named shell", async () => {
    const zsh = await run(["zsh"])
    expect(zsh.code).toBe(EXIT_OK)
    expect(zsh.stdout.startsWith("#compdef cognia-agent\n")).toBe(true)
    expect((await run(["bash"])).stdout).toContain(
      "complete -o default -F _cognia_agent cognia-agent"
    )
  })

  it("refuses an unknown shell and explains itself under --help", async () => {
    for (const argv of [[], ["tcsh"], ["toString"], ["bash", "zsh"]]) {
      const refused = await run(argv)
      expect(refused.code).toBe(EXIT_USAGE)
      expect(refused.stdout).toBe("")
      expect(refused.stderr).toContain("bash or zsh")
    }
    expect(await run(["--help"])).toEqual({ code: EXIT_OK, stdout: COMPLETIONS_HELP, stderr: "" })
  })
})
