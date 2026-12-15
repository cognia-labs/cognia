import assert from "node:assert/strict"
import { test } from "node:test"
import { cp, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { syncIos } from "./sync-ios.mjs"

for (const scenario of ["success", "drift", "corrupt", "live-reload"]) {
  test(`iOS offline sync checks provenance and the native copy — ${scenario}`, async (t) => {
    const root = await mkdtemp(path.join(tmpdir(), "ios-offline-"))
    t.after(() => rm(root, { recursive: true, force: true }))
    let inputs = 0
    const calls = []
    const output = path.join(root, "out")
    const native = path.join(root, "mobile/ios/App/App")
    const task = syncIos({
      root, env: { COGNIA_MOBILE_DEV_URL: "http://localhost:3002", TAURI_DEV_HOST: "localhost" },
      fingerprint: async () => scenario === "drift" ? String(++inputs) : "same",
      run: async (command, args, { env }) => {
        assert.equal(env.NEXT_PUBLIC_PLATFORM, "mobile")
        assert.equal(env.COGNIA_MOBILE_DEV, "0")
        assert.equal(env.COGNIA_MOBILE_DEV_URL, undefined)
        assert.equal(env.TAURI_DEV_HOST, undefined)
        calls.push(args.join(" "))
        if (args.includes("build")) {
          await mkdir(output)
          await writeFile(path.join(output, "index.html"), "ok")
          await writeFile(path.join(output, "sw.js"), "stale")
        }
        if (args.includes("sync:ios")) {
          await cp(output, path.join(native, "public"), { recursive: true })
          if (scenario === "corrupt") await writeFile(path.join(native, "public/index.html"), "bad")
          await writeFile(path.join(native, "capacitor.config.json"), JSON.stringify({
            appId: "com.cognia.mobile", server: scenario === "live-reload" ? { url: "http://localhost" } : {},
          }))
        }
      },
    })
    if (scenario === "success") {
      await task
      assert.deepEqual(calls, ["run mobile:prepare", "scripts/build/with-plugin-artifacts.mjs -- next build --webpack", "run postbuild", "--filter mobile run sync:ios"])
      await assert.rejects(cp(path.join(native, "public/sw.js"), path.join(root, "test.js")), { code: "ENOENT" })
    } else {
      await assert.rejects(task, { drift: /inputs changed/, corrupt: /mismatch/, "live-reload": /live-reload/ }[scenario])
      if (scenario === "drift") assert.ok(!calls.some(call => call.includes("sync:ios")))
    }
  })
}
