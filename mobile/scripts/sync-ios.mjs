import path from "node:path"
import { fileURLToPath } from "node:url"
import { commandRunner } from "./android.mjs"
import { buildOfflineWeb, sourceFingerprint, verifyOfflineConfig } from "./android-artifact.mjs"

export async function syncIos({
  root = fileURLToPath(new URL("../..", import.meta.url)),
  env: inherited = process.env,
  run: execute = commandRunner,
  fingerprint,
} = {}) {
  const env = {
    ...inherited,
    NEXT_PUBLIC_PLATFORM: "mobile",
    COGNIA_MOBILE_DEV: "0",
    COGNIA_NEXT_DIST_DIR: ".next",
    NODE_OPTIONS: inherited.NODE_OPTIONS || "--max-old-space-size=16384",
  }
  delete env.COGNIA_MOBILE_DEV_URL
  delete env.TAURI_DEV_HOST
  const run = (command, args, extra) => execute(command, args, { cwd: root, env, ...extra })
  const native = path.join(root, "mobile/ios/App/App")
  await buildOfflineWeb({
    run,
    fingerprint: fingerprint ?? (() => sourceFingerprint(root, run, env)),
    output: path.join(root, "out"),
    copied: path.join(native, "public"),
    sync: () => run("pnpm", ["--filter", "mobile", "run", "sync:ios"]),
  })
  await verifyOfflineConfig(path.join(native, "capacitor.config.json"))
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await syncIos()
}
