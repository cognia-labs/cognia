// One description of the native helper binaries every CLI layout must carry.
//
// Three build scripts stage the same helpers into three different layouts
// (`build-cli.mjs` for the published npm package, `build-cli-binary.mjs` for the
// pkg layout, `build-cli-bun.mjs` for the Bun single-file targets), and each had
// its own hardcoded pair of names, source paths, existence checks and chmod
// calls. Adding a helper meant editing four places and the odds of missing one
// were exactly what they sound like: a layout that ships without a helper still
// starts, and then refuses at runtime with an error whose remedy is a build
// command the user cannot run.
//
// The set itself comes from `NATIVE_HOSTS`, which is also what decides what gets
// built, so "built" and "shipped" cannot disagree.

import path from "node:path"

import { NATIVE_HOSTS } from "./ensure-native-hosts.mjs"

/**
 * Env var pointing at a prebuilt binary for that helper. Release runners that
 * cross-compile set these because `target/release` on the build host holds the
 * wrong architecture.
 */
export const HOST_PATH_OVERRIDES = {
  "cognia-external-agent-launcher": "COGNIA_EXTERNAL_AGENT_LAUNCHER_PATH",
  "cognia-sandbox-exec": "COGNIA_SANDBOX_EXEC_PATH",
  "cognia-task-workspace-worker": "COGNIA_TASK_WORKSPACE_WORKER_PATH",
}

/** The command that produces the helper, quoted back at whoever is missing it. */
export const HOST_BUILD_HINTS = {
  "cognia-external-agent-launcher": "pnpm cli:external-host:build",
  "cognia-sandbox-exec": "pnpm cli:sandbox-exec:build",
  "cognia-task-workspace-worker": "pnpm cli:worker-workspace:build",
}

/**
 * Resolve every helper for one layout.
 *
 * `suffix` is the platform executable extension, which differs per build script
 * because the Bun path cross-compiles and cannot read `process.platform`.
 */
export function nativeHostFiles(root, options = {}) {
  const suffix = options.suffix ?? ""
  const env = options.env ?? process.env
  return NATIVE_HOSTS.map((host) => {
    const name = `${host.bin}${suffix}`
    const overrideEnv = HOST_PATH_OVERRIDES[host.bin]
    const override = overrideEnv ? env[overrideEnv] : undefined
    return {
      bin: host.bin,
      name,
      overrideEnv,
      overridden: Boolean(override),
      source: override || path.join(root, "target", "release", name),
      hint: HOST_BUILD_HINTS[host.bin] ?? "pnpm cli:native-hosts:build",
    }
  })
}

/** Where the npm package keeps the helpers of one platform. */
export function nativeHostDirectory(platform = process.platform, arch = process.arch) {
  return path.join("native", `${platform}-${arch}`)
}

/**
 * DLLs the Windows directory of the npm package carries besides the helpers. npm
 * installs ast-grep without the Visual C++ runtime it imports, and `ast-grep/binary.ts`
 * in the sidecar points it at this directory.
 */
export const PUBLISHED_WINDOWS_LIBRARIES = ["vcruntime140.dll"]

/** Platforms whose helpers the published npm package carries. */
export const PUBLISHED_HOST_TARGETS = ["darwin-arm64", "linux-x64", "win32-x64"]

/**
 * Native files a published package lacks, as paths relative to its `dist/`. An npm
 * package is built on one runner and installed on every platform, so it must be
 * handed what the other runners built.
 */
export function missingPublishedHosts(outDir, exists) {
  return PUBLISHED_HOST_TARGETS.flatMap((target) => {
    const [platform, arch] = target.split("-")
    const names =
      platform === "win32"
        ? [...nativeHostFileNames(".exe"), ...PUBLISHED_WINDOWS_LIBRARIES]
        : nativeHostFileNames()
    return names.map((name) => path.join(nativeHostDirectory(platform, arch), name))
  }).filter((file) => !exists(path.join(outDir, file)))
}

/** Just the filenames, for archive-mode and manifest checks. */
export function nativeHostFileNames(suffix = "") {
  return NATIVE_HOSTS.map((host) => `${host.bin}${suffix}`)
}

/**
 * The helpers whose source is missing, with the command that would produce it.
 * Returned rather than thrown so each build script keeps its own error prefix.
 */
export function missingNativeHosts(files, exists) {
  return files.filter((file) => !exists(file.source))
}

/**
 * Helpers the package would install without their executable bit, as paths
 * relative to its root. `pnpm pack` keeps the bit only for `bin` and for the
 * files `publishConfig.executableFiles` names, whatever the mode on disk.
 */
export function unmarkedPublishedHosts(manifest) {
  const marked = new Set(
    (manifest.publishConfig?.executableFiles ?? []).map((file) => path.posix.normalize(file))
  )
  return PUBLISHED_HOST_TARGETS.filter((target) => !target.startsWith("win32"))
    .flatMap((target) => nativeHostFileNames().map((name) => `dist/native/${target}/${name}`))
    .filter((file) => !marked.has(file))
}
