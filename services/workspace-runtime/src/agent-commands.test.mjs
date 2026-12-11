import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { readAgentBundle, resolveCommand, withBundlePath } from "./agent-commands.mjs"

async function tempDir(t, prefix) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}

/** A staged bundle tree as `cognia-sandboxd install` leaves it. */
async function stageBundle(t, { libc = "glibc", manifest } = {}) {
  const root = await tempDir(t, "cognia-agent-bundle-")
  await fs.mkdir(path.join(root, libc, "bin"), { recursive: true })
  await fs.mkdir(path.join(root, "common", "bin"), { recursive: true })
  await fs.writeFile(
    path.join(root, "bundle-manifest.json"),
    JSON.stringify(
      manifest ?? {
        version: 1,
        releaseTag: "v1.2.3",
        runtimes: [
          { id: "codex", libc: ["glibc", "musl"], commands: [{ name: "codex" }] },
          { id: "gemini-cli", libc: ["glibc"], commands: [{ name: "gemini" }] },
          { id: "musl-only", libc: ["musl"], commands: [{ name: "only-musl" }] },
          { id: "claude-code", libc: ["glibc"], commands: [{ name: "claude" }, { name: "codex" }] },
        ],
      }
    )
  )
  return root
}

test("a staged bundle reports its release, libc tree, PATH entries and that libc's commands", async (t) => {
  const root = await stageBundle(t)
  assert.deepEqual(await readAgentBundle(root), {
    root,
    releaseTag: "v1.2.3",
    libc: "glibc",
    bin: [path.join(root, "glibc", "bin"), path.join(root, "common", "bin")],
    commands: ["claude", "codex", "gemini"],
  })
  const musl = await stageBundle(t, { libc: "musl" })
  assert.deepEqual((await readAgentBundle(musl)).commands, ["codex", "only-musl"])
})

test("no manifest or no staged libc tree is no bundle", async (t) => {
  assert.equal(await readAgentBundle(await tempDir(t, "cognia-empty-")), null)
  const root = await stageBundle(t)
  await fs.rm(path.join(root, "glibc"), { recursive: true })
  assert.equal(await readAgentBundle(root), null)
  const broken = await stageBundle(t)
  await fs.writeFile(path.join(broken, "bundle-manifest.json"), "{not json")
  assert.equal(await readAgentBundle(broken), null)
})

test("the bundle's directories go first on PATH, once", async (t) => {
  const bundle = await readAgentBundle(await stageBundle(t))
  const [libcBin, commonBin] = bundle.bin
  assert.equal(
    withBundlePath(bundle, `/usr/bin:${libcBin}:/bin`),
    [libcBin, commonBin, "/usr/bin", "/bin"].join(path.delimiter)
  )
  assert.equal(withBundlePath(null, "/usr/bin"), "/usr/bin")
  assert.equal(withBundlePath(bundle, undefined), [libcBin, commonBin].join(path.delimiter))
})

test("commands resolve the way a shell-less spawn would, without running", async (t) => {
  const dir = await tempDir(t, "cognia-resolve-")
  const bin = path.join(dir, "bin")
  await fs.mkdir(bin)
  await fs.writeFile(path.join(bin, "codex"), "#!/bin/sh\n", { mode: 0o755 })
  await fs.writeFile(path.join(bin, "notes"), "plain file", { mode: 0o644 })
  await fs.mkdir(path.join(bin, "folder"))

  assert.equal(
    await resolveCommand("codex", { envPath: `/nonexistent:${bin}` }),
    path.join(bin, "codex")
  )
  assert.equal(await resolveCommand("notes", { envPath: bin }), null, "not executable")
  assert.equal(await resolveCommand("folder", { envPath: bin }), null, "a directory")
  assert.equal(
    await resolveCommand("codex", { envPath: "relative/bin" }),
    null,
    "relative PATH entries are skipped"
  )
  assert.equal(await resolveCommand("bin/codex", { cwd: dir }), path.join(bin, "codex"))
  assert.equal(await resolveCommand(path.join(bin, "codex")), path.join(bin, "codex"))
  for (const bad of ["", "co\0dex", undefined, 7]) {
    assert.equal(await resolveCommand(bad, { envPath: bin }), null)
  }
})
