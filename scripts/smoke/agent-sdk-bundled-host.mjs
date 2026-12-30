import { execFileSync, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const root = path.resolve(import.meta.dirname, "../..")
const target =
  process.argv.slice(2).find((arg) => arg !== "--") ?? `${process.platform}-${process.arch}`
const packageName = `agent-host-${target}`
const packageRoot = path.join(root, "packages", packageName)
if (!fs.existsSync(packageRoot)) throw new Error(`unsupported agent host target: ${target}`)

const hostManifest = JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8"))
const hostExecutable = path.join(packageRoot, hostManifest.bin["cognia-agent"])
const claudeProbe = spawnSync(hostExecutable, [], {
  cwd: packageRoot,
  env: { ...process.env, COGNIA_ROLE: "claude-probe" },
  encoding: "utf8",
  timeout: 30_000,
})
if (claudeProbe.status !== 0) {
  throw new Error(
    `embedded Claude executable probe failed (${claudeProbe.status ?? "signal"})\n${claudeProbe.stdout}\n${claudeProbe.stderr}`
  )
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-agent-bundled-host-"))
try {
  // npm's JSON report has changed shape between majors, so look for the file.
  const pack = (cwd) => {
    const directory = fs.mkdtempSync(path.join(tempRoot, "tarball-"))
    execFileSync("npm", ["pack", "--silent", "--pack-destination", directory], {
      cwd,
      stdio: ["ignore", "ignore", "inherit"],
    })
    return path.join(directory, fs.readdirSync(directory)[0])
  }
  const hostTarball = pack(packageRoot)
  const sdkTarball = pack(path.join(root, "packages", "agent"))
  const consumer = path.join(tempRoot, "consumer")
  fs.mkdirSync(consumer)
  fs.writeFileSync(
    path.join(consumer, "package.json"),
    JSON.stringify({ name: "agent-bundled-host-smoke", private: true, type: "module" })
  )
  execFileSync(
    "npm",
    ["install", "--ignore-scripts", "--no-audit", "--no-fund", sdkTarball, hostTarball],
    { cwd: consumer, stdio: "inherit" }
  )
  fs.writeFileSync(
    path.join(consumer, "smoke.mjs"),
    `import { createCogniaClient } from "@cognia/agent";
const client = await createCogniaClient({ host: { kind: "bundled", startupTimeoutMs: 30000 } });
try {
  const status = await client.runtime.status();
  if (status.status !== "ready") throw new Error("bundled host did not become ready");
} finally {
  await client.close();
}
`
  )
  const smoke = spawnSync(process.execPath, [path.join(consumer, "smoke.mjs")], {
    cwd: consumer,
    encoding: "utf8",
    timeout: 60_000,
  })
  if (smoke.status !== 0) {
    throw new Error(
      `bundled host smoke failed (${smoke.status ?? "signal"})\n${smoke.stdout}\n${smoke.stderr}`
    )
  }
  process.stdout.write(`Agent SDK bundled ${target} host smoke passed\n`)
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true })
}
