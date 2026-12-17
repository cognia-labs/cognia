#!/usr/bin/env node
// Verify a temporary checkout from the main workspace so Cargo discovers one
// config and the same absolute macOS linker. Only the manifest moves.
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../../", import.meta.url))

export function verificationPlan(directory, args, main = root, env = process.env) {
  if (!directory || !["check", "test", "clippy"].includes(args[0]))
    throw new Error("Usage: pnpm rust:worktree <temporary-checkout> <check|test|clippy> [args...]")
  const child = fs.realpathSync(directory)
  const parent = fs.realpathSync(main)
  if (child === parent) throw new Error("Use Cargo directly in the main checkout")
  for (const flag of args.slice(1)) {
    if (flag === "--") break
    if (/^--(?:manifest-path|target-dir|config)(?:=|$)/.test(flag))
      throw new Error("Worktree verification owns the manifest, target and Cargo configuration")
  }
  const manifest = path.join(child, "Cargo.toml")
  if (!fs.statSync(manifest).isFile()) throw new Error("Expected a workspace manifest")
  // A different toolchain or build configuration must be honored in its own
  // checkout. Never force a foreign linker or flags onto an older revision.
  const compatible =
    [parent, child].every(
      (dir) =>
        !fs.existsSync(path.join(dir, ".cargo/config")) &&
        !fs.existsSync(path.join(dir, "rust-toolchain"))
    ) &&
    [".cargo/config.toml", "rust-toolchain.toml", "src-tauri/scripts/macos-lld-linker.sh"].every(
      (file) => {
        const local = path.join(child, file)
        return (
          fs.existsSync(local) &&
          fs.readFileSync(local).equals(fs.readFileSync(path.join(parent, file)))
        )
      }
    )
  const localTarget = path.join(child, "target")
  fs.mkdirSync(localTarget, { recursive: true })
  const stat = fs.lstatSync(localTarget, { bigint: true })
  if (!stat.isDirectory()) throw new Error("Expected a local worktree target directory")
  const isolated = () => ({
    cwd: child,
    args,
    env: { ...env, CARGO_TARGET_DIR: localTarget, CARGO_BUILD_BUILD_DIR: localTarget },
  })
  if (
    !compatible ||
    args[0] === "clippy" ||
    process.platform === "win32" ||
    [
      "CARGO_BUILD_BUILD_DIR",
      "CARGO_INCREMENTAL",
      "CARGO_BUILD_INCREMENTAL",
      "RUSTC_WORKSPACE_WRAPPER",
      "CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER",
    ].some((key) => env[key] !== undefined)
  )
    return isolated()

  // Cargo includes the workspace wrapper path in local crate hashes only.
  // Give each checkout a distinct pass-through, so an older sibling with
  // preserved mtimes cannot run a test built from another checkout. Registry
  // dependencies still share the same fingerprints. Clippy owns its wrapper.
  if (!fs.existsSync("/usr/bin/env")) return isolated()
  const wrapper = path.join(localTarget, `.cognia-rustc-${stat.ino}-${stat.birthtimeNs}`)
  try {
    fs.symlinkSync("/usr/bin/env", wrapper)
  } catch (error) {
    if (error.code !== "EEXIST") throw error
    if (fs.readlinkSync(wrapper) !== "/usr/bin/env") throw new Error("Unexpected workspace wrapper")
  }
  return {
    cwd: parent,
    args: [args[0], "--manifest-path", manifest, ...args.slice(1)],
    env: {
      ...env,
      CARGO_TARGET_DIR: path.resolve(
        parent,
        env.CARGO_TARGET_DIR || env.CARGO_BUILD_TARGET_DIR || "target"
      ),
      CARGO_INCREMENTAL: "0",
      RUSTC_WORKSPACE_WRAPPER: wrapper,
    },
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { cwd, args, env } = verificationPlan(process.argv[2], process.argv.slice(3))
  const result = spawnSync("cargo", args, { cwd, env, stdio: "inherit" })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
}
