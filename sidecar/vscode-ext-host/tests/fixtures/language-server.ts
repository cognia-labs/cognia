// A small language server whose end a test chooses: `workspace/executeCommand`
// with `exit` (code 0), `kill` (ended by a signal) or `disconnect` (closes its
// output and keeps running). `descendant` starts a process that ignores
// SIGTERM and answers with its pid.
import { spawn } from "node:child_process"
import { closeSync } from "node:fs"
import {
  StreamMessageReader,
  StreamMessageWriter,
  createMessageConnection,
} from "vscode-jsonrpc/node"

const connection = createMessageConnection(
  new StreamMessageReader(process.stdin),
  new StreamMessageWriter(process.stdout)
)

connection.onRequest("initialize", () => ({ capabilities: {} }))
connection.onRequest("shutdown", () => null)
connection.onNotification("exit", () => process.exit(0))
connection.onRequest("workspace/executeCommand", ({ command }: { command: string }) => {
  if (command === "exit") process.exit(0)
  if (command === "kill") process.kill(process.pid, "SIGKILL")
  if (command === "disconnect") {
    closeSync(1)
    return new Promise(() => setInterval(() => {}, 1_000))
  }
  if (command === "descendant") {
    const child = spawn(
      process.execPath,
      ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"],
      { stdio: "ignore" }
    )
    return child.pid ?? null
  }
  return process.pid
})
connection.listen()
