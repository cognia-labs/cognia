#!/usr/bin/env node
/** Release signing is separate from the unsigned, credential-free local build. */
import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { getAndroidVersion, isVersionSynced } from "../../scripts/sync/version-sync.mjs"

const ROOT = fileURLToPath(new URL("../../", import.meta.url))
const APPLICATION_ID = "com.cognia.mobile"
const SIGNING_ENV = ["ANDROID_KEYSTORE_PASSWORD", "ANDROID_KEY_ALIAS", "ANDROID_KEY_PASSWORD", "ANDROID_SIGNING_CERT_SHA256"]

function required(env, names) {
  for (const name of names) {
    if (typeof env[name] !== "string" || !env[name].trim()) throw new Error(`Missing ${name}`)
    if (/[\r\n\0]/.test(env[name])) throw new Error(`Invalid multiline ${name}`)
  }
}

function certificateDigest(value) {
  if (!/^(?:[a-f\d]{64}|(?:[a-f\d]{2}:){31}[a-f\d]{2})$/i.test(value)) {
    throw new Error("ANDROID_SIGNING_CERT_SHA256 must be a SHA-256 certificate fingerprint")
  }
  return value.replaceAll(":", "").toLowerCase()
}

export function releaseIdentity(root, env) {
  const version = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version
  const identity = getAndroidVersion(version)
  if (env.GITHUB_REF_NAME !== `v${version}`) throw new Error("Release tag must exactly match root package.json version")
  const properties = readFileSync(path.join(root, "mobile/android/version.properties"), "utf8")
  if (!isVersionSynced(properties, "android-properties", version)) {
    throw new Error("Android version is stale; run pnpm version:sync")
  }
  return identity
}

/**
 * Push client configuration every standard release APK ships with. Neither file
 * is tracked (mobile/android/.gitignore); without them Gradle builds a variant
 * whose FCM registration is refused and whose HMS push is compiled out
 * (`HUAWEI_PUSH_CONFIGURED`), and nothing in the tagged build said so.
 */
const PUSH_CONFIGS = [
  {
    env: "ANDROID_GOOGLE_SERVICES_JSON_BASE64",
    file: "google-services.json",
    packages: (json) =>
      Array.isArray(json?.client)
        ? json.client.map((client) => client?.client_info?.android_client_info?.package_name)
        : [],
    appId: (json) => json?.project_info?.project_id,
  },
  {
    env: "ANDROID_AGCONNECT_SERVICES_JSON_BASE64",
    file: "agconnect-services.json",
    packages: (json) => [json?.client?.package_name],
    appId: (json) => json?.client?.app_id,
  },
]

function canonicalBase64(name, encoded) {
  // Buffer.from is intentionally permissive; require canonical base64 before decoding secrets.
  const bytes = Buffer.from(encoded, "base64")
  if (!bytes.length || bytes.toString("base64") !== encoded) throw new Error(`Invalid ${name}`)
  return bytes
}

function pushConfig(entry, env) {
  const bytes = canonicalBase64(entry.env, env[entry.env])
  let json
  try {
    json = JSON.parse(bytes.toString("utf8"))
  } catch {
    throw new Error(`${entry.env} is not a JSON client configuration`)
  }
  if (!entry.packages(json).includes(APPLICATION_ID)) {
    throw new Error(`${entry.env} has no client for ${APPLICATION_ID}`)
  }
  const appId = entry.appId(json)
  if (typeof appId !== "string" || !appId.trim()) throw new Error(`${entry.env} has no app identity`)
  return bytes
}

export function preflight({ root = ROOT, env = process.env } = {}) {
  releaseIdentity(root, env)
  required(env, [
    ...SIGNING_ENV,
    "ANDROID_KEYSTORE_BASE64",
    "RUNNER_TEMP",
    "GITHUB_OUTPUT",
    ...PUSH_CONFIGS.map((entry) => entry.env),
  ])
  certificateDigest(env.ANDROID_SIGNING_CERT_SHA256)
  // Validate every push configuration before any file is written, so a bad
  // secret fails the release without leaving partial material behind.
  const pushFiles = PUSH_CONFIGS.map((entry) => ({ entry, bytes: pushConfig(entry, env) }))
  const keystore = canonicalBase64("ANDROID_KEYSTORE_BASE64", env.ANDROID_KEYSTORE_BASE64)
  const directory = mkdtempSync(path.join(env.RUNNER_TEMP, "cognia-android-signing-"))
  chmodSync(directory, 0o700)
  const keystorePath = path.join(directory, "release.keystore")
  try {
    writeFileSync(keystorePath, keystore, { mode: 0o600, flag: "wx" })
    appendFileSync(env.GITHUB_OUTPUT, `keystore_path=${keystorePath}\nsigning_directory=${directory}\n`)
  } catch (error) {
    rmSync(directory, { recursive: true, force: true })
    throw error
  } finally {
    keystore.fill(0)
  }
  const pushConfigPaths = pushFiles.map(({ entry, bytes }) => {
    const target = path.join(root, "mobile/android/app", entry.file)
    writeFileSync(target, bytes, { mode: 0o644 })
    return target
  })
  return { keystorePath, directory, pushConfigPaths }
}

function runTool(command, args, env) {
  try {
    return execFileSync(command, args, { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
  } catch {
    // Never echo signing subprocess output: failures can contain secret input.
    throw new Error(`${path.basename(command)} ${args[0]} failed`)
  }
}

export function packageRelease({ root = ROOT, env = process.env, run = runTool } = {}) {
  const { versionName, versionCode } = releaseIdentity(root, env)
  required(env, [...SIGNING_ENV, "ANDROID_KEYSTORE_PATH", "ANDROID_HOME"])
  const expectedCertificate = certificateDigest(env.ANDROID_SIGNING_CERT_SHA256)
  if (!existsSync(env.ANDROID_KEYSTORE_PATH)) throw new Error("Signing keystore does not exist")
  const tools = path.join(env.ANDROID_HOME, "build-tools/36.0.0")
  const input = path.join(root, "mobile/android/app/build/outputs/apk/release/app-release-unsigned.apk")
  if (!existsSync(input)) throw new Error("Unsigned release APK does not exist")
  const outputDirectory = path.join(root, "dist/mobile")
  mkdirSync(outputDirectory, { recursive: true })
  const staging = mkdtempSync(path.join(outputDirectory, ".signing-"))
  const filename = `cognia-${versionName}-android.apk`
  const apk = path.join(staging, filename)
  try {
    run(path.join(tools, "zipalign"), ["-c", "-P", "16", "4", input], env)
    run(path.join(tools, "apksigner"), [
      "sign", "--ks", env.ANDROID_KEYSTORE_PATH, "--ks-key-alias", env.ANDROID_KEY_ALIAS,
      "--ks-pass", "env:ANDROID_KEYSTORE_PASSWORD", "--key-pass", "env:ANDROID_KEY_PASSWORD",
      "--v4-signing-enabled", "false", "--out", apk, input,
    ], env)
    const certificate = run(path.join(tools, "apksigner"), ["verify", "--verbose", "--print-certs", apk], env)
    const digests = [...certificate.matchAll(/^Signer #\d+ certificate SHA-256 digest:\s*([a-f\d]+)\s*$/gim)]
    if (digests.length !== 1 || digests[0][1].toLowerCase() !== expectedCertificate) {
      throw new Error("APK signer does not match ANDROID_SIGNING_CERT_SHA256")
    }
    if (/^Signer #\d+ certificate DN:.*\bCN\s*=\s*Android Debug\b/im.test(certificate)) {
      throw new Error("Debug signing certificates cannot be released")
    }
    const badging = run(path.join(tools, "aapt"), ["dump", "badging", apk], env)
    const manifest = /^package: name='([^']+)' versionCode='([^']+)' versionName='([^']+)'/m.exec(badging)
    if (!manifest || manifest[1] !== APPLICATION_ID || manifest[2] !== String(versionCode) || manifest[3] !== versionName) {
      throw new Error("APK package/version does not match the release")
    }
    if (/^application-debuggable\b/m.test(badging)) throw new Error("Debuggable APK cannot be released")
    // The google-services plugin turns google-services.json into string
    // resources; their absence means this APK cannot register for FCM.
    const resources = run(path.join(tools, "aapt"), ["dump", "--values", "resources", apk], env)
    if (!/:string\/google_app_id:/.test(resources)) {
      throw new Error("Release APK has no Firebase configuration; FCM push would be refused")
    }
    const sha256 = createHash("sha256").update(readFileSync(apk)).digest("hex")
    const metadata = { version: versionName, versionCode, package: APPLICATION_ID, filename, sha256, signingCertificateSha256: expectedCertificate, push: ["fcm", "hms"] }
    writeFileSync(path.join(staging, `${filename}.sha256`), `${sha256}  ${filename}\n`)
    writeFileSync(path.join(staging, `${filename}.metadata.json`), `${JSON.stringify(metadata, null, 2)}\n`)
    for (const name of [filename, `${filename}.sha256`, `${filename}.metadata.json`]) {
      renameSync(path.join(staging, name), path.join(outputDirectory, name))
    }
    return metadata
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

const MANIFEST = "mobile/android/app/src/main/AndroidManifest.xml"
const HANDLE_ALL_URLS = "delegate_permission/common.handle_all_urls"

/**
 * The manifest's one `autoVerify` intent filter (F5 App Links): what it acts on
 * and the hosts and paths it claims. `mobile/scripts/android-app-links.test.mjs`
 * pins its shape; the release check below verifies its hosts.
 */
export function appLinkFilter(manifest) {
  const verified = [...manifest.matchAll(/<intent-filter\b([^>]*)>([\s\S]*?)<\/intent-filter>/g)]
    .filter(([, attributes]) => /android:autoVerify="true"/.test(attributes))
  if (verified.length !== 1) throw new Error("The Android manifest must declare exactly one verified App Links filter")
  const body = verified[0][2]
  const names = (tag) => [...body.matchAll(new RegExp(`<${tag}\\s+android:name="([^"]+)"`, "g"))].map((match) => match[1])
  const data = (attribute) =>
    [...body.matchAll(new RegExp(`<data\\b[^>]*\\bandroid:${attribute}="([^"]+)"`, "g"))].map((match) => match[1])
  return {
    actions: names("action"),
    categories: names("category"),
    schemes: data("scheme"),
    hosts: data("host"),
    paths: data("path"),
    prefixOrPattern: /android:path(?:Prefix|Pattern|AdvancedPattern|Suffix)=/.test(body),
  }
}

/**
 * Android opens the app's verified links only when each claimed host serves
 * `/.well-known/assetlinks.json` (the cognia-services share Worker) naming
 * this package and the certificate the APK is signed with, as a 200
 * `application/json` answer without redirects. Fails the release otherwise:
 * an APK whose links silently open in the browser is the failure this guards.
 */
export async function verifyAppLinks({ root = ROOT, env = process.env, fetch: fetchImpl = fetch } = {}) {
  required(env, ["ANDROID_SIGNING_CERT_SHA256"])
  const expected = certificateDigest(env.ANDROID_SIGNING_CERT_SHA256)
  const { hosts } = appLinkFilter(readFileSync(path.join(root, MANIFEST), "utf8"))
  for (const host of hosts) {
    const url = `https://${host}/.well-known/assetlinks.json`
    let response
    try {
      response = await fetchImpl(url, { redirect: "manual", headers: { accept: "application/json" } })
    } catch (error) {
      throw new Error(`${url} is unreachable (${error.message}); Android cannot verify the app's links`)
    }
    if (response.status !== 200) throw new Error(`${url} answered ${response.status}; Android cannot verify the app's links`)
    if (!/^application\/json\b/i.test(response.headers.get("content-type") ?? "")) {
      throw new Error(`${url} is not served as application/json`)
    }
    let statements
    try {
      statements = JSON.parse(await response.text())
    } catch {
      throw new Error(`${url} is not JSON`)
    }
    const vouched =
      Array.isArray(statements) &&
      statements.some(
        (statement) =>
          Array.isArray(statement?.relation) &&
          statement.relation.includes(HANDLE_ALL_URLS) &&
          statement.target?.namespace === "android_app" &&
          statement.target?.package_name === APPLICATION_ID &&
          Array.isArray(statement.target?.sha256_cert_fingerprints) &&
          statement.target.sha256_cert_fingerprints.some(
            (fingerprint) => typeof fingerprint === "string" && fingerprint.replaceAll(":", "").toLowerCase() === expected
          )
      )
    if (!vouched) throw new Error(`${url} does not list ${APPLICATION_ID} with the release signing certificate`)
  }
  return hosts
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [mode, ...extra] = process.argv.slice(2)
    if (extra.length || !["preflight", "app-links", "package"].includes(mode)) {
      throw new Error("Usage: android-release.mjs preflight|app-links|package")
    }
    if (mode === "preflight") preflight()
    else if (mode === "app-links") await verifyAppLinks()
    else packageRelease()
    console.log(`[android-release] ${mode} passed`)
  } catch (error) {
    console.error(`[android-release] ${error.message}`)
    process.exitCode = 1
  }
}
