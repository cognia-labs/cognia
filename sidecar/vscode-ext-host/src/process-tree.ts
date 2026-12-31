import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process"

/**
 * End `child` with everything it started.
 *
 * On POSIX the child leads its own process group (`detached`). Windows has
 * neither groups nor signals: ending only the child would leave its
 * descendants, which nothing can find afterwards, so `taskkill` walks the tree
 * while the child is still in it.
 */
export function killProcessTree(
  child: ChildProcess,
  signal: "SIGTERM" | "SIGKILL",
  platform: NodeJS.Platform = process.platform
): void {
  // The pid of a process that ended may belong to another one by now.
  // `superviseProcessTree` ends what the child left behind.
  if (!child.pid || hasEnded(child)) return
  if (platform === "win32") {
    const kill = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    })
    kill.once("error", () => child.kill("SIGKILL"))
    kill.unref()
    return
  }
  try {
    process.kill(-child.pid, signal)
  } catch {
    child.kill("SIGKILL")
  }
}

/** Whether the end of `child` has been seen. A signal leaves no exit code. */
export function hasEnded(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null
}

/** The notifications that tell the Rust host which processes this host runs. */
export type ProcessReport = (
  method: "host:processStarted" | "host:processEnded",
  params: { pid: number }
) => void

let report: ProcessReport = () => {}

export function reportProcessesTo(next: ProcessReport): void {
  report = next
}

/**
 * Look after a child that leads its own process group, right after `spawn`.
 *
 * The Rust host is told about it: when this host is ended by force it cannot
 * stop its children, and on POSIX they are outside its own group. When the
 * child ends, the rest of its group ends too. This is the only moment to do
 * that, because once the group is empty its id can be given to another one.
 */
export function superviseProcessTree(
  child: ChildProcess,
  platform: NodeJS.Platform = process.platform
): void {
  const { pid } = child
  if (!pid) return
  report("host:processStarted", { pid })
  child.once("exit", () => {
    if (platform !== "win32") {
      try {
        process.kill(-pid, "SIGKILL")
      } catch {
        // Nothing was left.
      }
    }
    report("host:processEnded", { pid })
  })
}

/** One process of the Windows process table. */
export interface WindowsProcess {
  pid: number
  parentPid: number
  rssBytes: number
  /** When it started, in 100 ns ticks. */
  startedAt: number
}

/**
 * Answers each input line with the process table on one line. Every column is
 * a number, so the console's encoding cannot change it.
 */
const TABLE_SCRIPT = `
while ($null -ne [Console]::In.ReadLine()) {
  try {
    $rows = Get-CimInstance -Query 'SELECT ProcessId,ParentProcessId,WorkingSetSize,CreationDate FROM Win32_Process' |
      ForEach-Object { '{0} {1} {2} {3}' -f $_.ProcessId, $_.ParentProcessId, $_.WorkingSetSize, $(if ($_.CreationDate) { $_.CreationDate.Ticks } else { 0 }) }
    [Console]::Out.WriteLine($rows -join ';')
  } catch {
    [Console]::Out.WriteLine('error ' + $_.Exception.HResult)
  }
}`

const TABLE_TIMEOUT_MS = 15_000

export function parseProcessTable(line: string): WindowsProcess[] {
  const rows = line
    .split(";")
    .map((row) => /^(\d+) (\d+) (\d+) (\d+)$/.exec(row.trim()))
    .filter((row) => row !== null)
    .map(([, pid, parentPid, rssBytes, startedAt]) => ({
      pid: Number(pid),
      parentPid: Number(parentPid),
      rssBytes: Number(rssBytes),
      startedAt: Number(startedAt),
    }))
  if (rows.length === 0)
    throw new Error(`the process table could not be read: ${line.slice(0, 80)}`)
  return rows
}

/**
 * Memory of `root` and its descendants, 0 when it is gone. A row keeps the pid
 * of a parent that ended, and Windows gives pids out again, so a child counts
 * only when it is not older than its parent.
 */
export function sumProcessTree(table: WindowsProcess[], root: number): number {
  const children = new Map<number, WindowsProcess[]>()
  for (const row of table) {
    if (row.pid === row.parentPid) continue
    const siblings = children.get(row.parentPid)
    if (siblings) siblings.push(row)
    else children.set(row.parentPid, [row])
  }
  const queue = table.filter((row) => row.pid === root)
  let total = 0
  for (let row = queue.pop(); row; row = queue.pop()) {
    total += row.rssBytes
    const parent = row
    queue.push(
      ...(children.get(parent.pid) ?? []).filter((child) => child.startedAt >= parent.startedAt)
    )
  }
  return total
}

type StartReader = () => ChildProcessWithoutNullStreams

const startPowerShell: StartReader = () =>
  spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", TABLE_SCRIPT], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  })

/**
 * Reads the Windows process table through one PowerShell that stays open:
 * starting it takes longer than the query. It ends with this process, whose
 * end closes its input.
 */
export class WindowsProcessTable {
  private reader: ChildProcessWithoutNullStreams | null = null
  private pending: Promise<WindowsProcess[]> | null = null

  constructor(
    private readonly start: StartReader = startPowerShell,
    private readonly timeoutMs = TABLE_TIMEOUT_MS
  ) {}

  /** The current table. Callers that ask together share one query. */
  read(): Promise<WindowsProcess[]> {
    this.pending ??= this.query().finally(() => {
      this.pending = null
    })
    return this.pending
  }

  private query(): Promise<WindowsProcess[]> {
    const reader = (this.reader ??= this.open())
    return new Promise((resolve, reject) => {
      let buffer = ""
      const settle = (finish: () => void) => {
        clearTimeout(timer)
        reader.stdout.off("data", onData)
        reader.off("error", onEnd)
        reader.off("exit", onEnd)
        finish()
      }
      const fail = (error: Error) =>
        settle(() => {
          // A reader that failed once may answer this query to the next one.
          if (this.reader === reader) this.reader = null
          reader.kill()
          reject(error)
        })
      const onEnd = (reason: unknown) =>
        fail(
          reason instanceof Error ? reason : new Error(`powershell.exe ended (${String(reason)})`)
        )
      const onData = (chunk: Buffer) => {
        buffer += chunk.toString("latin1")
        const end = buffer.indexOf("\n")
        if (end < 0) return
        try {
          const table = parseProcessTable(buffer.slice(0, end))
          settle(() => resolve(table))
        } catch (error) {
          fail(error as Error)
        }
      }
      const timer = setTimeout(
        () => fail(new Error(`no process table within ${this.timeoutMs} ms`)),
        this.timeoutMs
      )
      timer.unref()
      reader.stdout.on("data", onData)
      reader.once("error", onEnd)
      reader.once("exit", onEnd)
      reader.stdin.write("\n")
    })
  }

  private open(): ChildProcessWithoutNullStreams {
    const reader = this.start()
    // Without a query in progress nothing else listens for its end.
    const forget = () => {
      if (this.reader === reader) this.reader = null
    }
    reader.on("error", forget)
    reader.on("exit", forget)
    reader.stdin.on("error", () => {})
    reader.stderr.resume()
    // It must not keep the host alive.
    reader.unref()
    for (const stream of [reader.stdin, reader.stdout, reader.stderr]) {
      ;(stream as unknown as { unref?: () => void }).unref?.()
    }
    return reader
  }
}
