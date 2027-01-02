import { execFile } from "node:child_process"
import { promisify } from "node:util"

const run = promisify(execFile)

export async function stopWindowsProcessTree(pid, execute = run) {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) {
    throw new RangeError("Expected a child PID")
  }
  try {
    await execute("taskkill", ["/PID", String(pid), "/T", "/F"], {
      windowsHide: true,
      timeout: 5_000,
      killSignal: "SIGKILL",
    })
  } catch (cause) {
    throw Object.assign(
      new Error(`Could not stop process tree ${pid}: ${cause.message}`, { cause }),
      {
        code: "windows_tree_unconfirmed",
      }
    )
  }
}
