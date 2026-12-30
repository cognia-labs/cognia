import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"

import {
  CLI_WORKER_ENTRYPOINTS,
  cliArchiveName,
  cliLayoutName,
  cliTarget,
  hostTargetName,
  parseCliBuildArgs,
  supportedCliTargets,
} from "./cli-bun-contract.mjs"

test("target manifest preserves every published agent-host artifact name", () => {
  assert.deepEqual(supportedCliTargets(), ["darwin-arm64", "linux-x64", "win32-x64"])
  assert.deepEqual(cliTarget("darwin-arm64"), {
    name: "darwin-arm64",
    bunTarget: "bun-darwin-arm64",
    dist: "cognia-agent-macos-arm64",
    executable: "cognia-agent",
    claudePackage: "@anthropic-ai/claude-agent-sdk-darwin-arm64",
    claudeBinary: "claude",
    archive: "tar.gz",
  })
  assert.equal(cliTarget("linux-x64").dist, "cognia-agent-linux-x64")
  assert.equal(cliTarget("win32-x64").executable, "cognia-agent.exe")
})

test("host target resolution rejects unsupported release architectures", () => {
  assert.equal(hostTargetName("darwin", "arm64"), "darwin-arm64")
  assert.equal(hostTargetName("linux", "x64"), "linux-x64")
  assert.equal(hostTargetName("win32", "x64"), "win32-x64")
  assert.throws(() => hostTargetName("darwin", "x64"), /unsupported CLI release host/)
})

test("build arguments select one explicit target", () => {
  assert.deepEqual(parseCliBuildArgs(["--target", "linux-x64"], "darwin-arm64"), {
    targetName: "linux-x64",
    variant: "full",
    archive: false,
  })
  assert.deepEqual(parseCliBuildArgs([
    "--target=win32-x64",
    "--variant=all",
    "--archive",
  ], "darwin-arm64"), {
    targetName: "win32-x64",
    variant: "all",
    archive: true,
  })
  assert.throws(() => parseCliBuildArgs(["--layout-only"], "linux-x64"), /unknown build argument/)
  assert.deepEqual(parseCliBuildArgs(["--variant", "slim"], "linux-x64"), {
    targetName: "linux-x64",
    variant: "slim",
    archive: false,
  })
  assert.throws(() => parseCliBuildArgs(["--target", "freebsd-x64"], "darwin-arm64"), /unknown CLI target/)
  assert.throws(() => parseCliBuildArgs(["--variant", "tiny"], "darwin-arm64"), /unknown CLI variant/)
})

test("full artifact names stay stable while slim names are explicit", () => {
  const target = cliTarget("darwin-arm64")
  assert.equal(cliLayoutName(target, "full"), "cognia-agent-macos-arm64")
  assert.equal(cliArchiveName(target, "full"), "cognia-agent-macos-arm64.tar.gz")
  assert.equal(cliLayoutName(target, "slim"), "cognia-agent-macos-arm64-slim")
  assert.equal(cliArchiveName(target, "slim"), "cognia-agent-macos-arm64-slim.tar.gz")
})

test("default Bun release scripts prepare every generated runtime dependency", () => {
  const manifest = JSON.parse(
    fs.readFileSync(path.resolve(import.meta.dirname, "../../package.json"), "utf8")
  )
  assert.equal(manifest.scripts["cli:build:binary"], "bun scripts/build/build-cli-bun.mjs")
  assert.match(manifest.scripts["cli:release:prepare"], /sidecar:webclone:build/)
  assert.match(manifest.scripts["cli:release:prepare"], /copy-codegraph-grammars/)
  assert.match(manifest.scripts["cli:release:prepare"], /sidecar:vscode:build/)
  assert.match(manifest.scripts["cli:release:prepare"], /cli:native-hosts:build/)
  assert.equal(manifest.scripts["precli:build:binary"], "pnpm run cli:release:prepare")
})

test("the compiled core does not embed or extract the Claude executable", () => {
  const buildScript = fs.readFileSync(
    path.resolve(import.meta.dirname, "build-cli-bun.mjs"),
    "utf8"
  )
  assert.doesNotMatch(buildScript, /extractFromBunfs|embeddedClaudePath|type:\s*["']file["']/)
  assert.match(buildScript, /copyRequired\(claudeBinary, packagedClaude/)
})

test("both release pipelines stage verified native bridges before embedding their pins", () => {
  for (const name of ["build-cli-binary.mjs", "build-cli-bun.mjs"]) {
    const source = fs.readFileSync(path.resolve(import.meta.dirname, name), "utf8")
    const stage = source.indexOf("stageNativeAgentBridges({")
    const compile = source.indexOf(name === "build-cli-bun.mjs" ? "await Bun.build({" : "await esbuild.build({")
    assert.ok(stage >= 0, `${name} must stage the signed Node bridge dependency closure`)
    assert.ok(stage < compile, `${name} must verify pins before the CLI core embeds them`)
    if (name === "build-cli-bun.mjs") {
      assert.match(source, /Bun\.spawnSync\(\[\s*resolveNativeBridgeInterpreter\(\)/, "Bun must stage esbuild output in verified plain Node")
      const copied = source.indexOf("fs.cpSync(stagedNativeBridges.dir")
      assert.ok(copied > compile, "every Bun variant must copy the verified bridge closure")
      assert.ok(copied < source.indexOf("writeCliArtifactManifest(\n    layoutRoot"), "bridge files must enter the release integrity inventory")
    } else {
      assert.ok(stage < source.indexOf("fs.cpSync(sidecarOutDir, path.join(layoutDir"), "the plain Node layout must include the staged sidecar")
      assert.ok(stage < source.indexOf("fs.cpSync(sidecarOutDir, path.join(distDir"), "pkg layouts must include the staged sidecar")
    }
  }
})

test("the Node layouts carry the programs the host starts as children", () => {
  const source = fs.readFileSync(path.resolve(import.meta.dirname, "build-cli-binary.mjs"), "utf8")
  for (const stage of ["await stageSandboxChild({ root, outDir: sidecarOutDir })", "await stageWebcloneRunner({ root, outDir: sidecarOutDir })"]) {
    const at = source.indexOf(stage)
    assert.ok(at >= 0, stage)
    assert.ok(at < source.indexOf("fs.cpSync(sidecarOutDir, path.join(layoutDir"), `${stage} must run before the layout is copied`)
    assert.ok(at < source.indexOf("fs.cpSync(sidecarOutDir, path.join(distDir"), `${stage} must run before the pkg layouts are copied`)
  }
})

test("tagged macOS host publishing fails closed before Developer ID signing", () => {
  const workflow = fs.readFileSync(
    path.resolve(import.meta.dirname, "../../.github/workflows/release.yml"),
    "utf8"
  )
  const preflight = workflow.indexOf("node scripts/ci/require-macos-release-signing.mjs")
  const importCertificate = workflow.indexOf("apple-actions/import-codesign-certs@")
  const build = workflow.indexOf("pnpm cli:build:binary -- --target")

  assert.ok(preflight >= 0, "release workflow must run the signing preflight")
  assert.ok(preflight < importCertificate, "signing preflight must run before certificate import")
  assert.ok(importCertificate < build, "certificate import must run before the Bun build")
  for (const secret of [
    "APPLE_CERTIFICATE",
    "APPLE_CERTIFICATE_PASSWORD",
    "APPLE_SIGNING_IDENTITY",
    "APPLE_ID",
    "APPLE_PASSWORD",
    "APPLE_TEAM_ID",
  ]) {
    assert.match(workflow, new RegExp(`${secret}: \\\${\\{ secrets\\.${secret} \\}\\}`))
  }
  assert.match(workflow, /cli:build:binary -- --target \$\{\{ matrix\.target \}\} --variant all --archive/)
  // `--archive`: what runs is the unpacked upload, not the directory it came from.
  assert.match(workflow, /cli:smoke:bun -- \$\{\{ matrix\.target \}\} --variant=all --archive\n/)
  assert.match(workflow, /gh release upload.*-slim/s)
  assert.match(workflow, /notarytool submit.*cognia-agent-full\.zip.*--wait/s)
  assert.match(workflow, /notarytool submit.*cognia-agent-slim\.zip.*--wait/s)
})

test("each worker entrypoint exists and names itself by the path the executable embeds it at", () => {
  const root = path.resolve(import.meta.dirname, "../..")
  assert.ok(CLI_WORKER_ENTRYPOINTS.length > 0)
  for (const file of CLI_WORKER_ENTRYPOINTS) {
    // The module itself, or the resource lookup beside it, names the path.
    const own = path.join(root, file)
    const resources = path.join(path.dirname(own), "resources.ts")
    const source = [own, resources]
      .filter((candidate) => fs.existsSync(candidate))
      .map((candidate) => fs.readFileSync(candidate, "utf8"))
      .join("\n")
    assert.match(
      source,
      new RegExp(`COMPILED_WORKER_ENTRY = "\\./${file.replaceAll(".", "\\.")}"`),
      `${file} must start its worker by its own path from the repository root`
    )
  }
})

test("Bun can import the plugin loader without a Node-only development hook", async (t) => {
  const { spawnSync } = await import("node:child_process")
  const hook = new URL("../../cli/src/plugin/esm-reload-hook.ts", import.meta.url)
  const result = spawnSync("bun", ["--no-env-file", "-e",
    `import { pluginEntryUrl } from ${JSON.stringify(hook.href)}; console.log(typeof pluginEntryUrl)`,
  ], { encoding: "utf8" })
  if (result.error?.code === "ENOENT") return t.skip("Bun is not installed")
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim(), "function")
})
