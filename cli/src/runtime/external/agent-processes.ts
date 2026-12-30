/**
 * What an agent has running on this machine besides itself.
 *
 * An agent that ends its turn may leave a command behind (a dev server, a
 * watcher) that goes on writing files. The caller compares this list from
 * before and after a turn (`lib/ai/agent/external/host/turn-processes.ts`).
 * The desktop's answer is `left_running.rs` in `crates/cognia-external-agent`;
 * the two decide alike.
 *
 * A detached command has lost its parent, so descent alone does not find it.
 * It is told by the mark in its environment. macOS hides the environment of
 * the programs it ships (`/bin/bash`, `sleep`), so an orphan that works in the
 * turn's directory counts as well.
 */

import { execFile } from "node:child_process"
import fs from "node:fs"
import path from "node:path"

/** Set on every agent process and inherited by what it starts. */
export const AGENT_PROCESS_ENV = "COGNIA_AGENT_PROCESS"

/** Names this host too: another Cognia may run an agent under the same id. */
export function agentProcessMark(agentId: string, hostPid = process.pid): string {
  return `${hostPid}/${agentId}`
}

/** Whether a process id belongs to the agent: its own, or `<agentId>:<suffix>`. */
export function isAgentProcessId(processId: string, agentId: string): boolean {
  return processId === agentId || processId.startsWith(`${agentId}:`)
}

export interface ProcessRow {
  pid: number
  parent: number
  /** When it started, in any form that stays the same for one process. */
  started: string
  /** Its environment carries the agent's mark. */
  marked: boolean
  /** Read for orphans only. */
  cwd?: string
}

export interface AgentProcessQuery {
  agentId: string
  /** Ids an earlier answer gave. One that still runs is listed, whatever became of its links. */
  known?: readonly string[]
  /** Pids of the agent's own processes. */
  leaders: readonly number[]
  workspace?: string
}

/** The rows that belong to the agent, without the agent's own processes. */
export function selectAgentProcesses(
  rows: readonly ProcessRow[],
  agent: Omit<AgentProcessQuery, "agentId">,
  hostPid = process.pid
): string[] {
  const { workspace } = agent
  const known = new Set(agent.known)
  const seen = new Set(agent.leaders)
  const children = new Map<number, ProcessRow[]>()
  for (const row of rows) {
    const siblings = children.get(row.parent)
    if (siblings) siblings.push(row)
    else children.set(row.parent, [row])
  }
  const found: ProcessRow[] = []
  const take = (row: ProcessRow) => {
    if (seen.has(row.pid)) return
    seen.add(row.pid)
    found.push(row)
  }
  for (const leader of agent.leaders) children.get(leader)?.forEach(take)
  for (const row of rows) {
    // In a container this host can be pid 1, and then its own children look orphaned.
    const orphan = row.parent === 1 && hostPid !== 1
    const atWork = orphan && workspace && row.cwd && isInside(row.cwd, workspace)
    if (row.marked || known.has(processId(row)) || atWork) take(row)
  }
  // Grows while it runs: each one found brings what it started.
  for (const row of found) children.get(row.pid)?.forEach(take)
  return found.map(processId)
}

/** A pid alone is given out again after its process ended. */
function processId(row: ProcessRow): string {
  return `${row.pid}@${row.started}`
}

function isInside(target: string, root: string): boolean {
  const relative = path.relative(root, target)
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
}

/** `null` when this machine cannot tell. */
export async function listAgentProcesses(agent: AgentProcessQuery): Promise<string[] | null> {
  const mark = `${AGENT_PROCESS_ENV}=${agentProcessMark(agent.agentId)}`
  try {
    const rows =
      process.platform === "linux"
        ? readProcFs(mark)
        : process.platform === "darwin"
          ? await readMacProcesses(mark, agent.workspace !== undefined)
          : null
    if (!rows) return null
    // The directory an agent is given can be a link; a process reports the real one.
    const { workspace } = agent
    const real = workspace && (readOr(() => fs.realpathSync(workspace)) || workspace)
    return selectAgentProcesses(rows, { ...agent, workspace: real })
  } catch {
    return null
  }
}

/** `mark` stands in `environment` for the agent itself or one of its `<id>:<suffix>` processes. */
export function carriesMark(environment: string, mark: string): boolean {
  for (let at = environment.indexOf(mark); at >= 0; at = environment.indexOf(mark, at + 1)) {
    const next = environment[at + mark.length]
    if (next === undefined || next === ":" || next === " " || next === "\0") return true
  }
  return false
}

function readProcFs(mark: string): ProcessRow[] {
  const rows: ProcessRow[] = []
  for (const entry of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue
    let stat: string
    try {
      stat = fs.readFileSync(`/proc/${entry}/stat`, "utf8")
    } catch {
      continue // It ended meanwhile.
    }
    // `pid (name) state parent ...`; the name can hold spaces and brackets.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
    if (fields[0] === "Z" || fields[0] === "X") continue
    const parent = Number(fields[1])
    rows.push({
      pid: Number(entry),
      parent,
      started: fields[19]!,
      // Unreadable for another user's process, which no agent of ours started.
      marked: carriesMark(
        readOr(() => fs.readFileSync(`/proc/${entry}/environ`, "utf8")),
        mark
      ),
      ...(parent === 1 ? { cwd: readOr(() => fs.readlinkSync(`/proc/${entry}/cwd`)) } : {}),
    })
  }
  return rows
}

function readOr(read: () => string): string {
  try {
    return read()
  } catch {
    return ""
  }
}

async function readMacProcesses(mark: string, withCwd: boolean): Promise<ProcessRow[]> {
  const user = String(process.getuid!())
  // `-E` adds the environment after the command.
  const listing = run("ps", ["-xEww", "-U", user, "-o", "pid=,ppid=,stat=,lstart=,command="])
  const cwds = withCwd ? run("lsof", ["-a", "-u", user, "-d", "cwd", "-Fpn"]) : ""
  const cwdOf = parseLsofCwds(await cwds)
  return parseMacProcesses(await listing, mark).map((row) => {
    const cwd = cwdOf.get(row.pid)
    return cwd ? { ...row, cwd } : row
  })
}

export function parseMacProcesses(listing: string, mark: string): ProcessRow[] {
  const rows: ProcessRow[] = []
  for (const line of listing.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d+)\s(.*)$/.exec(line)
    if (!match || match[3]!.startsWith("Z")) continue
    rows.push({
      pid: Number(match[1]),
      parent: Number(match[2]),
      started: match[4]!.replace(/\s+/g, " "),
      marked: carriesMark(match[5]!, mark),
    })
  }
  return rows
}

/** `lsof -Fpn`: a `p<pid>` line, then the `n<path>` of its directory. */
export function parseLsofCwds(listing: string): Map<number, string> {
  const cwds = new Map<number, string>()
  let pid = 0
  for (const line of listing.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1))
    else if (line.startsWith("n")) cwds.set(pid, line.slice(1))
  }
  return cwds
}

const LISTING_TIMEOUT_MS = 10_000
const LISTING_ENV: Record<string, string> = {
  PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
  // `lstart` is written in the user's language otherwise.
  LC_ALL: "C",
}

function run(command: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      {
        env: LISTING_ENV as NodeJS.ProcessEnv,
        maxBuffer: 64 * 1024 * 1024,
        timeout: LISTING_TIMEOUT_MS,
      },
      // lsof also exits 1 when one process ended while it looked.
      (error, stdout) =>
        error && !(command === "lsof" && stdout) ? reject(error) : resolve(stdout)
    )
  })
}
