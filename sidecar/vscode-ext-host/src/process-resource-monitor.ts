import { execFile } from "node:child_process"

import { sumProcessTree, WindowsProcessTable } from "./process-tree"

export interface ProcessResourceMonitorOptions {
  pid: number
  memoryLimitMb?: number
  sampleIntervalMs?: number
  onLimitExceeded: (error: Error) => void
  /**
   * The memory cannot be read, so the limit is not enforced. Called once, after
   * several samples in a row have failed.
   */
  onUnavailable?: (error: Error) => void
}

export interface ProcessResourceMonitorDependencies {
  readRssBytes(pid: number): Promise<number>
  setInterval(callback: () => void, ms: number): NodeJS.Timeout
  clearInterval(handle: NodeJS.Timeout): void
}

/** The Windows process table takes longer to read than `ps`. */
const DEFAULT_SAMPLE_INTERVAL_MS = process.platform === "win32" ? 2_000 : 1_000
const FAILED_SAMPLES_BEFORE_REPORT = 3

/**
 * Supervise the child with everything it started. On POSIX that is its process
 * group: protocol children are launched with `detached: true`, so the group id
 * is the root child pid and descendants cannot evade accounting by forking.
 * Windows has no groups, so there it is the tree below the child. A descendant
 * whose own parent has ended is not counted.
 */
export function monitorProcessResources(
  options: ProcessResourceMonitorOptions,
  dependencies: ProcessResourceMonitorDependencies = defaultDependencies()
): () => void {
  if (!options.memoryLimitMb) return () => undefined
  const limitBytes = options.memoryLimitMb * 1024 * 1024
  let disposed = false
  let sampling = false
  let failed = 0
  const sample = async () => {
    if (disposed || sampling) return
    sampling = true
    try {
      const rssBytes = await dependencies.readRssBytes(options.pid)
      failed = 0
      if (!disposed && rssBytes > limitBytes) {
        disposed = true
        dependencies.clearInterval(timer)
        options.onLimitExceeded(
          new Error(`IDE_PROTOCOL_MEMORY_LIMIT_EXCEEDED: rss=${rssBytes} limit=${limitBytes}`)
        )
      }
    } catch (error) {
      // Not a process that ended: that reads as zero bytes, and exit/close
      // supervision owns lifecycle reporting. The samples themselves fail.
      failed += 1
      if (!disposed && failed === FAILED_SAMPLES_BEFORE_REPORT) {
        const reason = error instanceof Error ? error.message : String(error)
        options.onUnavailable?.(new Error(`IDE_PROTOCOL_MEMORY_LIMIT_UNAVAILABLE: ${reason}`))
      }
    } finally {
      sampling = false
    }
  }
  const timer = dependencies.setInterval(
    () => void sample(),
    options.sampleIntervalMs ?? DEFAULT_SAMPLE_INTERVAL_MS
  )
  timer.unref?.()
  void sample()
  return () => {
    if (disposed) return
    disposed = true
    dependencies.clearInterval(timer)
  }
}

const windowsProcesses = new WindowsProcessTable()

async function readProcessTreeRssBytes(pid: number): Promise<number> {
  return sumProcessTree(await windowsProcesses.read(), pid)
}

export async function readProcessGroupRssBytes(pid: number): Promise<number> {
  const stdout = await new Promise<string>((resolve, reject) => {
    execFile(
      "ps",
      ["-axo", "pgid=,rss="],
      { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 },
      (error, output) => {
        if (error) reject(error)
        else resolve(output)
      }
    )
  })
  let kib = 0
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line)
    if (match && Number(match[1]) === pid) kib += Number(match[2])
  }
  return kib * 1024
}

function defaultDependencies(): ProcessResourceMonitorDependencies {
  return {
    readRssBytes: process.platform === "win32" ? readProcessTreeRssBytes : readProcessGroupRssBytes,
    setInterval,
    clearInterval,
  }
}
