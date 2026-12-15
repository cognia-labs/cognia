import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { buildProfile } from "./build-profile.mjs"

test("success, failure and interruption all leave a concurrent normal export alone", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "cognia-profile-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, "out"))
  await mkdir(join(root, "out-profile"))
  const normal = join(root, "out/index.html")
  for (const exit of [{ code: 1 }, { signal: "SIGTERM", code: null }, { code: 0 }]) {
    await writeFile(normal, "original")
    const run = buildProfile(root, async ({ args, env }) => {
      assert.deepEqual(args, ["next", "build", "--webpack", "--profile"])
      assert.equal(env.COGNIA_PROFILE_EXPORT, "1")
      assert.equal(await readFile(normal, "utf8"), "original")
      await writeFile(normal, "concurrent")
      return exit
    })
    if (exit.code === 0) {
      await run
      const marker = await readFile(join(root, "out-profile/.cognia-profile.json"), "utf8")
      assert.equal(JSON.parse(marker).profile, "profiling")
    } else await assert.rejects(run, /profiling build failed/)
    assert.equal(await readFile(normal, "utf8"), "concurrent")
  }
})
