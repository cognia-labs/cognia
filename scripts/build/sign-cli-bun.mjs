import { spawnSync } from "node:child_process"

function codesign(args, spawnSyncImpl) {
  const result = spawnSyncImpl("codesign", args, { encoding: "utf8" })
  if (result.status !== 0) {
    throw new Error(
      `codesign failed (${result.status ?? result.signal ?? "unknown"})\n${result.stdout ?? ""}\n${result.stderr ?? ""}`
    )
  }
}

function signCliNativeHelper(file, identity, spawnSyncImpl) {
  const timestamp = identity ? ["--timestamp"] : []
  codesign(["--force", "--options", "runtime", ...timestamp, "--sign", identity || "-", file], spawnSyncImpl)
}

export function signCliBridgeHelper(file, identity, spawnSyncImpl = spawnSync) {
  signCliNativeHelper(file, identity, spawnSyncImpl)
  codesign(["--verify", "--verbose=3", file], spawnSyncImpl)
}

export function signCliArtifacts({
  targetName,
  executable,
  nativeHelpers,
  entitlements,
  identity,
  spawnSyncImpl = spawnSync,
}) {
  if (targetName !== "darwin-arm64") return false

  const signingMode = identity ? "developer-id" : "ad-hoc"
  const signer = identity || "-"
  const timestampArgs = identity ? ["--timestamp"] : []

  const runCodesign = (args) => codesign(args, spawnSyncImpl)

  for (const helper of nativeHelpers) {
    signCliNativeHelper(helper, identity, spawnSyncImpl)
  }
  runCodesign([
    "--deep",
    "--force",
    "--options",
    "runtime",
    ...timestampArgs,
    "--entitlements",
    entitlements,
    "--sign",
    signer,
    executable,
  ])
  for (const helper of nativeHelpers) {
    runCodesign(["--verify", "--verbose=3", helper])
  }
  runCodesign(["--verify", "--verbose=3", executable])
  return signingMode
}
