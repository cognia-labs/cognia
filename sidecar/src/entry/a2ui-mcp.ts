import { runA2uiStdio } from "../mcp/servers/a2ui-stdio.ts"
import { errorMessage } from "../shared/errors.ts"
import { installProcessShutdownGuards } from "../shared/process-guards.ts"

const server = runA2uiStdio()
let closed = false

function shutdown(exitCode = 0) {
  if (closed) return
  closed = true
  disposeGuards()
  server.close()
  setImmediate(() => process.exit(exitCode))
}

const disposeGuards = installProcessShutdownGuards({
  output: process.stdout,
  onBrokenPipe: () => shutdown(0),
  onSignal: () => shutdown(0),
  onUnexpectedOutputError: (err) => {
    process.stderr.write(`[a2ui-mcp] stdout error: ${errorMessage(err)}\n`)
    shutdown(1)
  },
})

process.stdin.once("end", () => shutdown(0))
