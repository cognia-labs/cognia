import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { test } from "node:test"

const { killProcessTree, parseProcessTable, sumProcessTree, WindowsProcessTable } =
  await import("../dist/process-tree.js")

const row = (pid: number, parentPid: number, rssBytes: number, startedAt: number) => ({
  pid,
  parentPid,
  rssBytes,
  startedAt,
})

test("a tree counts every descendant, and no child of a pid's earlier owner", () => {
  const table = [
    row(0, 0, 8, 0),
    row(10, 4, 100, 50),
    row(11, 10, 20, 60),
    row(12, 11, 3, 70),
    // Its parent was an earlier process that also had pid 10.
    row(13, 10, 1_000, 40),
    row(20, 4, 500, 80),
  ]
  assert.equal(sumProcessTree(table, 10), 123)
  assert.equal(sumProcessTree(table, 0), 8)
  assert.equal(sumProcessTree(table, 99), 0)
})

test("a table line is read, and a line without one is an error", () => {
  assert.deepEqual(parseProcessTable("4 0 12 638000000000000000;8 4 34 5\r"), [
    row(4, 0, 12, 638000000000000000),
    row(8, 4, 34, 5),
  ])
  assert.throws(() => parseProcessTable("error -2147217387"), /could not be read/)
})

/** A reader that answers each input line with the next of `answers`. */
function standIn(answers: string[], onStart: () => void) {
  return () => {
    onStart()
    const script = `
      const answers = ${JSON.stringify(answers)};
      require("node:readline").createInterface({ input: process.stdin })
        .on("line", () => console.log(answers.shift() ?? "error"))`
    return spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "pipe"] })
  }
}

test("one reader answers every query, and queries made together share an answer", async () => {
  let started = 0
  const table = new WindowsProcessTable(standIn(["1 0 10 1", "1 0 20 1"], () => (started += 1)))
  const [first, shared] = await Promise.all([table.read(), table.read()])
  assert.equal(first, shared)
  assert.equal(sumProcessTree(first, 1), 10)
  assert.equal(sumProcessTree(await table.read(), 1), 20)
  assert.equal(started, 1)
})

test("a failed query rejects and the next one starts a new reader", async () => {
  let started = 0
  const table = new WindowsProcessTable(() =>
    standIn(started === 0 ? ["error 5"] : ["1 0 10 1"], () => (started += 1))()
  )
  await assert.rejects(table.read(), /could not be read/)
  assert.equal(sumProcessTree(await table.read(), 1), 10)
  assert.equal(started, 2)

  const silent = new WindowsProcessTable(
    () =>
      spawn(process.execPath, ["-e", "process.stdin.resume()"], {
        stdio: ["pipe", "pipe", "pipe"],
      }),
    50
  )
  await assert.rejects(silent.read(), /no process table within 50 ms/)
  const missing = new WindowsProcessTable(() => spawn("/nonexistent/powershell.exe"))
  await assert.rejects(missing.read(), /ENOENT/)
})

test("ending a process ends what it started", { skip: process.platform === "win32" }, async () => {
  const child = spawn("/bin/sh", ["-c", "sleep 30 & echo $!; wait"], {
    detached: true,
    stdio: ["ignore", "pipe", "ignore"],
  })
  const descendant = Number(
    await new Promise((resolve) => child.stdout!.once("data", (chunk) => resolve(String(chunk))))
  )
  killProcessTree(child, "SIGTERM")
  await new Promise((resolve) => child.once("exit", resolve))
  for (let attempt = 0; attempt < 200; attempt += 1) {
    try {
      process.kill(descendant, 0)
    } catch {
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.fail("the descendant still runs")
})
