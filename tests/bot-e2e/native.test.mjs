import test from "node:test"
import assert from "node:assert/strict"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { readFileSync } from "node:fs"
import { nativeArtifact, nativeBuildJobs, nativeTestEnvironment } from "./native.mjs"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

test("local Matrix fixture builds share a single job unless the caller chose a limit", () => {
  assert.equal(nativeBuildJobs({}), "1")
  assert.equal(nativeBuildJobs({ CARGO_BUILD_JOBS: "3" }), "3")
  assert.equal(nativeBuildJobs({ CI: "1" }), "2")
})

test("both Matrix browser lanes stay headless with an inherited Playwright inspector", () => {
  const parent = { PWDEBUG: "1", PLAYWRIGHT_HTML_OPEN: "always", PATH: "/tools" }
  for (const tauri of [false, true]) {
    const child = nativeTestEnvironment({ browser: true, tauri, verificationUi: tauri }, parent)
    assert.equal(child.PWDEBUG, "0")
    assert.equal(child.PLAYWRIGHT_HTML_OPEN, "never")
    assert.equal(child.COGNIA_IM_TAURI, tauri ? "1" : "0")
    assert.equal(child.PATH, parent.PATH)
  }
  assert.equal(nativeTestEnvironment({ browser: false }, parent).PWDEBUG, "1")
  assert.equal(parent.PLAYWRIGHT_HTML_OPEN, "always")
})

test("the Matrix IPC fixture creates its WebView hidden and blocks macOS activation before run", () => {
  const source = readFileSync(new URL("./tauri-bridge.rs", import.meta.url), "utf8")
  const builder = source.slice(
    source.indexOf("WebviewWindowBuilder::new"),
    source.indexOf(".on_page_load")
  )
  for (const option of ["visible", "focused", "focusable"]) {
    assert.ok(builder.includes(`.${option}(false)`), option)
  }
  const policy = source.indexOf("set_activation_policy(tauri::ActivationPolicy::Prohibited)")
  assert.ok(policy > source.indexOf(".build(context)") && policy < source.indexOf("app.run("))
})

const artifact = (executable) => ({
  reason: "compiler-artifact",
  target: {
    name: "connector-native-fixture",
    kind: ["bin"],
    src_path: path.join(root, "tests/bot-e2e/native-bridge.rs"),
  },
  executable,
})

test("uses Cargo's exact executable for explicit or configured build targets", () => {
  for (const directory of [
    "debug",
    "aarch64-apple-darwin/debug",
    "x86_64-unknown-linux-gnu/debug",
  ]) {
    const executable = path.join(root, "target", directory, "connector-native-fixture")
    assert.equal(nativeArtifact(artifact(executable)), executable)
  }
})

test("ignores dependencies, same-name foreign sources and non-executable artifacts", () => {
  const valid = artifact("/native/fixture")
  for (const message of [
    { ...valid, reason: "build-finished" },
    { ...valid, executable: null },
    { ...valid, target: { ...valid.target, kind: ["lib"] } },
    { ...valid, target: { ...valid.target, name: "another-bin" } },
    { ...valid, target: { ...valid.target, src_path: "/unrelated/native-bridge.rs" } },
  ])
    assert.equal(nativeArtifact(message), undefined)
})

test("Tauri lane requires the actual Wry fixture source and target", () => {
  const valid = artifact("/native/tauri-fixture")
  assert.equal(nativeArtifact(valid, true), undefined)
  valid.target.name = "connector-tauri-fixture"
  valid.target.src_path = path.join(root, "tests/bot-e2e/tauri-bridge.rs")
  assert.equal(nativeArtifact(valid, true), valid.executable)
  assert.equal(nativeArtifact(valid), undefined)
})
