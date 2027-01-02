import { randomUUID } from "node:crypto"
import { readdir } from "node:fs/promises"
import path from "node:path"
import { commandRunner } from "../../mobile/scripts/android.mjs"
import {
  sourceFingerprint,
  verifyArtifact,
  verifyOfflineConfig,
} from "../../mobile/scripts/android-artifact.mjs"

const journey = "CogniaFirstRunTests/testStandaloneWorkspaceAndShareDraftSurviveRelaunch()"

function passedJourney(nodes) {
  return (
    Array.isArray(nodes) &&
    nodes.some(
      (node) =>
        (node.nodeType === "Test Case" &&
          node.nodeIdentifier === journey &&
          node.result === "Passed") ||
        passedJourney(node.children)
    )
  )
}

function selectIPhone(runtimes) {
  return runtimes
    .filter(
      (r) =>
        r.platform === "iOS" &&
        r.isAvailable &&
        ["arm64", "x86_64"].every((arch) => r.supportedArchitectures?.includes(arch))
    )
    .sort((a, b) => b.version.localeCompare(a.version, "en", { numeric: true }))
    .flatMap((runtime) =>
      runtime.supportedDeviceTypes
        .filter((device) => device.productFamily === "iPhone")
        .map((device) => [device.identifier, runtime.identifier])
    )[0]
}

export async function runIosSuite({
  xctestrun,
  execute = commandRunner,
  signal,
  allowBuildOnly = false,
}) {
  const run = (bin, args, seconds, capture = false, interruptible = true) => {
    const timeout = AbortSignal.timeout(seconds * 1000)
    return execute(bin, args, {
      capture,
      signal: signal && interruptible ? AbortSignal.any([signal, timeout]) : timeout,
    })
  }
  const list = await run("xcrun", ["simctl", "list", "runtimes", "-j"], 30, true)
  const target = selectIPhone(JSON.parse(list).runtimes)
  if (!target) {
    if (allowBuildOnly) return false
    throw new Error("Install a universal iOS Simulator runtime with arm64 and x86_64 support")
  }

  signal?.throwIfAborted()
  const name = `Cognia E2E ${randomUUID()}`
  const id = (await run("xcrun", ["simctl", "create", name, ...target], 60, true, false)).trim()
  if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id))
    throw new Error("simctl did not return a device UUID")
  const result = path.join(path.dirname(xctestrun), `${id}.xcresult`)
  const failures = []
  let booted = false
  try {
    await run("xcrun", ["simctl", "boot", id, "--arch=arm64"], 90)
    booted = true
    await run("xcrun", ["simctl", "bootstatus", id, "-b"], 300)
    await run(
      "xcodebuild",
      [
        "test-without-building",
        "-xctestrun",
        xctestrun,
        "-destination",
        `platform=iOS Simulator,id=${id},arch=x86_64`,
        "-destination-timeout",
        "45",
        "-parallel-testing-enabled",
        "NO",
        "-collect-test-diagnostics",
        "never",
        "-test-timeouts-enabled",
        "YES",
        "-default-test-execution-time-allowance",
        "180",
        "-maximum-test-execution-time-allowance",
        "240",
        "-resultBundlePath",
        result,
      ],
      480
    )
    const readResults = async (section) =>
      JSON.parse(
        await run(
          "xcrun",
          ["xcresulttool", "get", "test-results", section, "--path", result],
          30,
          true
        )
      )
    const summary = await readResults("summary")
    if (
      summary.result !== "Passed" ||
      !Number.isSafeInteger(summary.passedTests) ||
      summary.passedTests < 1 ||
      summary.totalTestCount !== summary.passedTests ||
      summary.expectedFailures !== 0 ||
      summary.failedTests !== 0 ||
      summary.skippedTests !== 0
    ) {
      throw new Error(`Failed or incomplete iOS test run in ${result}`)
    }
    if (!passedJourney((await readResults("tests")).testNodes)) {
      throw new Error(`Missing passing iOS result for ${journey} in ${result}`)
    }
  } catch (error) {
    failures.push(error)
  } finally {
    for (const action of booted ? ["shutdown", "delete"] : ["delete"]) {
      try {
        await run("xcrun", ["simctl", action, id], 60, false, false)
      } catch (error) {
        failures.push(error)
      }
    }
  }
  if (failures.length === 1) throw failures[0]
  if (failures.length) throw new AggregateError(failures, `iOS test or cleanup failed for ${id}`)
  signal?.throwIfAborted()
  return true
}

async function main([directory, option, ...rest]) {
  if (!directory || (option && option !== "--allow-build-only") || rest.length) {
    throw new Error(
      "Usage: node scripts/e2e/ios-simulator.mjs <derivedDataPath> [--allow-build-only]"
    )
  }
  const root = path.resolve(import.meta.dirname, "../..")
  const products = path.resolve(directory, "Build/Products")
  const plans = (await readdir(products)).filter((file) =>
    /^App_iphonesimulator[\d.]+-x86_64\.xctestrun$/.test(file)
  )
  if (plans.length !== 1) throw new Error(`Expected one App x86_64 UI test build in ${products}`)
  const app = path.join(products, "Debug-iphonesimulator/App.app")
  await verifyOfflineConfig(path.join(app, "capacitor.config.json"))
  const input = await sourceFingerprint(root, commandRunner, {
    ...process.env,
    NEXT_PUBLIC_PLATFORM: "mobile",
  })
  await verifyArtifact(path.join(app, "public"), input)
  const controller = new AbortController()
  const cancel = () => controller.abort()
  process.once("SIGINT", cancel)
  process.once("SIGTERM", cancel)
  try {
    const ran = await runIosSuite({
      xctestrun: path.join(products, plans[0]),
      allowBuildOnly: option === "--allow-build-only",
      signal: controller.signal,
    })
    if (!ran)
      console.warn(
        "::warning::No universal iOS simulator runtime. Only the build was verified. UI tests did not run."
      )
  } finally {
    process.off("SIGINT", cancel)
    process.off("SIGTERM", cancel)
  }
}

if (import.meta.main) await main(process.argv.slice(2))
