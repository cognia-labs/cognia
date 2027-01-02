import assert from "node:assert/strict"
import { test } from "node:test"
import { runIosSuite } from "./ios-simulator.mjs"

const iphone = { productFamily: "iPhone", identifier: "iphone" }
const runtime = {
  platform: "iOS",
  version: "26.5",
  identifier: "universal",
  isAvailable: true,
  supportedArchitectures: ["arm64", "x86_64"],
  supportedDeviceTypes: [{ productFamily: "iPad", identifier: "ipad" }, iphone],
}
const id = "91B51A38-3E67-448B-97ED-46C230553C73"
const xctestrun = "/build/App_iphonesimulator26.5-x86_64.xctestrun"
const passed = {
  result: "Passed",
  totalTestCount: 1,
  passedTests: 1,
  failedTests: 0,
  skippedTests: 0,
  expectedFailures: 0,
}
const journey = {
  nodeType: "Test Case",
  nodeIdentifier: "CogniaFirstRunTests/testStandaloneWorkspaceAndShareDraftSurviveRelaunch()",
  name: "testStandaloneWorkspaceAndShareDraftSurviveRelaunch()",
  result: "Passed",
}
const report = (...cases) => ({
  testNodes: [
    {
      nodeType: "Test Plan",
      name: "App",
      children: [{ nodeType: "UI test bundle", name: "CogniaUITests", children: cases }],
    },
  ],
})

function fixture({
  runtimes = [runtime],
  created = id,
  summary = passed,
  tests = report(journey),
  onCommand = () => {},
} = {}) {
  const calls = []
  const execute = async (bin, args, { signal }) => {
    assert.ok(signal instanceof AbortSignal)
    assert.equal(signal.aborted, false)
    calls.push([bin, ...args])
    onCommand(bin, args)
    if (args[0] === "xcresulttool") return JSON.stringify(args[3] === "summary" ? summary : tests)
    if (args[1] === "list") return JSON.stringify({ runtimes })
    if (args[1] === "create") return created + "\n"
    return ""
  }
  return {
    calls,
    start: (options) => runIosSuite({ xctestrun, execute, ...options }),
  }
}

test("boots a new native OS, targets only its translated app, and verifies the result bundle", async () => {
  const { calls, start } = fixture({
    runtimes: [
      { ...runtime, version: "27", isAvailable: false },
      { ...runtime, version: "26.6", supportedArchitectures: ["arm64"] },
      { ...runtime, version: "26.2", identifier: "older" },
      runtime,
    ],
  })
  await start()
  assert.deepEqual(calls[1].slice(-2), ["iphone", "universal"])
  assert.deepEqual(calls[2], ["xcrun", "simctl", "boot", id, "--arch=arm64"])
  assert.deepEqual(calls[3], ["xcrun", "simctl", "bootstatus", id, "-b"])
  const run = calls[4]
  assert.equal(run[1], "test-without-building")
  assert.equal(run[run.indexOf("-xctestrun") + 1], xctestrun)
  assert.equal(run[run.indexOf("-destination") + 1], `platform=iOS Simulator,id=${id},arch=x86_64`)
  assert.equal(run[run.indexOf("-parallel-testing-enabled") + 1], "NO")
  assert.equal(run[run.indexOf("-test-timeouts-enabled") + 1], "YES")
  assert.deepEqual(calls[5], [
    "xcrun",
    "xcresulttool",
    "get",
    "test-results",
    "summary",
    "--path",
    run[run.indexOf("-resultBundlePath") + 1],
  ])
  assert.deepEqual(calls[6], [
    "xcrun",
    "xcresulttool",
    "get",
    "test-results",
    "tests",
    "--path",
    run[run.indexOf("-resultBundlePath") + 1],
  ])
  assert.deepEqual(calls.slice(-2), [
    ["xcrun", "simctl", "shutdown", id],
    ["xcrun", "simctl", "delete", id],
  ])
})

test("requires a universal iPhone runtime unless the caller explicitly allows build-only CI", async () => {
  const { calls, start } = fixture({
    runtimes: [{ ...runtime, supportedArchitectures: ["arm64"] }],
  })
  await assert.rejects(start(), /universal iOS/)
  assert.equal(await start({ allowBuildOnly: true }), false)
  assert.deepEqual(
    calls.map((call) => call[2]),
    ["list", "list"]
  )
})

test("never passes a malformed create result to boot or delete", async () => {
  const { calls, start } = fixture({ created: "all" })
  await assert.rejects(start(), /UUID/)
  assert.equal(calls.length, 2)
})

test("cancellation cannot stop teardown or erase the original error", async () => {
  const controller = new AbortController()
  const { calls, start } = fixture({
    onCommand(bin) {
      if (bin === "xcodebuild") {
        controller.abort()
        throw Error("app timeout")
      }
    },
  })
  await assert.rejects(start({ signal: controller.signal }), /app timeout/)
  assert.deepEqual(calls.at(-1), ["xcrun", "simctl", "delete", id])
})

test("boot failure still deletes its own simulator and reports cleanup failure", async () => {
  const { calls, start } = fixture({
    onCommand(_, args) {
      if (args[1] === "bootstatus") throw Error("startup failed")
      if (args[1] === "delete") throw Error("delete failed")
    },
  })
  await assert.rejects(start(), (error) => {
    assert.deepEqual(
      error.errors.map((e) => e.message),
      ["startup failed", "delete failed"]
    )
    return true
  })
  assert.deepEqual(calls.at(-1), ["xcrun", "simctl", "delete", id])
})

test("rejects zero-test, skipped, and inconsistent summaries", async () => {
  for (const counts of [
    { passedTests: 0, totalTestCount: 0 },
    { skippedTests: 1 },
    { expectedFailures: 1 },
    { passedTests: "1" },
    { totalTestCount: 2 },
  ]) {
    const { start } = fixture({ summary: { ...passed, ...counts } })
    await assert.rejects(start(), /incomplete/)
  }
})

test("checks the full test identifier and outcome before accepting a green summary", async () => {
  const unrelated = { ...journey, nodeIdentifier: "OtherTests/" + journey.name }
  for (const tests of [
    {},
    report(),
    report(unrelated),
    report({ ...journey, nodeType: "Test Suite" }),
    report({ ...journey, result: "Skipped" }),
    report({ ...journey, result: "Failed" }, unrelated),
  ]) {
    const { calls, start } = fixture({ tests })
    await assert.rejects(start(), /CogniaFirstRunTests/)
    assert.deepEqual(calls.at(-1), ["xcrun", "simctl", "delete", id])
  }
  const { start } = fixture({
    summary: { ...passed, totalTestCount: 2, passedTests: 2 },
    tests: report(unrelated, journey),
  })
  assert.equal(await start(), true)
})
