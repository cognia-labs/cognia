#!/usr/bin/env node
/**
 * Gate: the external-agent runtime catalog governs every shipped runtime.
 *
 * The install-side twin of `check-agent-capabilities.mjs`. That gate keeps the
 * launch allowlist honest across TypeScript and Rust; this one keeps the
 * INSTALL story honest — which runtimes exist, which commands install them,
 * which versions Cognia has tested, and what is still ungoverned.
 *
 * Why it exists: presets described commands, and nothing described runtimes. A
 * preset could be added with an unpinned `npx -y <pkg>` launch, no version
 * probe and no supported range, and every existing gate would stay green.
 * `unpinnedLaunchWaivers` exists for that: a hole that is named and counted can
 * be closed, one that is invisible cannot.
 *
 * What is checked:
 *   1. schema — every entry has the fields its ownership mode requires;
 *   2. coverage — every shipped preset maps to exactly one runtime, and no
 *      catalog entry names a preset that does not exist;
 *   3. install — every install method names a package or an https script, and
 *      nothing in it is shell syntax: the CLI and the desktop show it as one
 *      command line and run it;
 *   4. docs link — a runtime the user installs links to the vendor's own
 *      instructions, which is all there is where no method runs;
 *   5. waivers — every unpinned launch is waived with a written reason, and no
 *      waiver names a runtime that is already pinned (the list may only shrink);
 *   6. launch parity — every non-package-runner launch command is in the
 *      security policy's binary allowlist, and every package-runner launch
 *      names a package in the npx allowlist;
 *   7. platform sanity — Windows-eligible runtimes support Windows, and no
 *      runtime claims a platform outside the known set;
 *   8. bundle classification — every runtime is either bundled or marked
 *      unavailable (with a reason) in `deploy/bundle/agent-versions.json`.
 *      The Runner and agent-bundle image builds refuse an unclassified one,
 *      so a catalog entry without it fails here, where it is written, rather
 *      than at release time;
 *   9. documentation — the external-agent pages state the catalog's runtime,
 *      preset and ACP runtime counts, and every backticked repository path on
 *      any page of that directory, in both languages, exists.
 *
 * What is NOT checked, and why: whether a version listed as certified actually
 * behaves. That is a runtime property no static gate can establish, and a check
 * claiming otherwise would read as coverage it does not have. It is pinned by
 * `lib/ai/agent/external/config/runtime-version.test.ts` at the policy level.
 *
 * Usage: pnpm audit:external-agent-runtimes
 */

import { existsSync, readdirSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"
import ts from "typescript"

import {
  PATHS as BUNDLE_PATHS,
  unclassifiedCatalogRuntimes,
} from "../build/bundle-agent-versions.mjs"

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..")

const read = (rel) => readFileSync(join(REPO_ROOT, rel), "utf8")
const readJson = (rel) => JSON.parse(read(rel))

const CATALOG = "protocol/external-agent-runtimes.json"
const SECURITY_POLICY = "protocol/external-agent-security-policy.json"
const PRESETS_TS = "packages/plugin-contract/src/lib/ai/agent/external/config/presets.ts"

const DOCS_DIRS = ["en", "zh"].map((lang) => `docs/content/docs/${lang}/chat/external-agents`)

// Pages that must state all three counts. A page that stops matching fails, so
// a reworded sentence cannot silently drop out of the check.
const COUNT_PAGES = new Set(["index.mdx", "ecosystem-presets.mdx"])
// Pages that point readers at the code and so must name at least one path.
const PATH_PAGES = new Set(["index.mdx", "integration.mdx"])
export const DOC_PAGES = DOCS_DIRS.flatMap((dir) =>
  readdirSync(join(REPO_ROOT, dir))
    .filter((name) => name.endsWith(".mdx"))
    .map((name) => `${dir}/${name}`)
)

// The wordings the pages use for each count; the first group is the number.
const COUNT_PATTERNS = {
  en: {
    runtimes: [/\b(\d+) runtimes\b(?! on ACP)/g],
    presets: [/\b(\d+) presets\b/g, /label="Presets" value="(\d+)"/g],
    "ACP runtimes": [/\b(\d+) of the \d+ runtimes\b/g, /\b(\d+) runtimes on ACP\b/g],
  },
  zh: {
    runtimes: [/(\d+) 个运行时(?!走 ACP)/g],
    presets: [/(\d+) 个预设/g, /label="预设" value="(\d+)"/g],
    "ACP runtimes": [/\d+ 个运行时中的 (\d+) 个/g, /(\d+) 个运行时走 ACP/g],
  },
}

const REPO_PATH =
  /^(?:app|components|crates|hooks|lib|packages|plugins|protocol|scripts|src-tauri|stores)\//

const KNOWN_PLATFORMS = new Set(["darwin", "linux", "win32"])
const OWNERSHIP_MODES = new Set(["managed", "system", "remote"])
const PACKAGE_RUNNERS = new Set(["npx", "pnpx", "bunx", "uvx"])
// Flags that belong to the runner itself, not to the runtime it runs.
const RUNNER_FLAGS = new Set(["-y", "--yes"])
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
/** A word of a command line that no shell reads as syntax, with a Python extra. */
const COMMAND_WORD = /^[A-Za-z0-9@=:.,/_+-]+(?:\[[a-z0-9,-]+\])?$/
const ENV_NAME = /^[A-Z][A-Z0-9_]*$/

/** Preset ids the app actually ships, read from the preset union. */
export function shippedPresetIds(presetsSource) {
  const source = ts.createSourceFile(PRESETS_TS, presetsSource, ts.ScriptTarget.Latest, true)
  if (source.parseDiagnostics.length > 0) {
    throw new Error(
      `cannot parse preset contract: ${ts.flattenDiagnosticMessageText(source.parseDiagnostics[0].messageText, " ")}`
    )
  }
  const declaration = source.statements.find(
    (statement) =>
      ts.isTypeAliasDeclaration(statement) &&
      statement.name.text === "ExternalAgentPresetId" &&
      statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
  )
  if (!declaration) {
    throw new Error(`missing exported ExternalAgentPresetId declaration in ${PRESETS_TS}`)
  }
  const members = ts.isUnionTypeNode(declaration.type) ? declaration.type.types : [declaration.type]
  const ids = members.map((member) => {
    if (!ts.isLiteralTypeNode(member) || !ts.isStringLiteral(member.literal)) {
      throw new Error("ExternalAgentPresetId must remain a closed string-literal union")
    }
    return member.literal.text
  })
  const executableIds = ids.filter((id) => id !== "custom")
  if (executableIds.length === 0) {
    throw new Error("ExternalAgentPresetId contains no executable preset ids")
  }
  return executableIds
}

/** Strip a Windows executable suffix and lower-case, as both launchers do. */
function baseCommand(command) {
  return command
    .trim()
    .toLowerCase()
    .replace(/\.(?:exe|cmd|bat)$/i, "")
}

function isPackageRunner(command) {
  return PACKAGE_RUNNERS.has(baseCommand(command))
}

export function checkSchema(catalog) {
  const errors = []
  if (typeof catalog.version !== "number") errors.push(`${CATALOG}: missing numeric "version"`)
  if (!Array.isArray(catalog.runtimes)) {
    errors.push(`${CATALOG}: missing "runtimes" array`)
    return errors
  }

  const seen = new Set()
  for (const entry of catalog.runtimes) {
    const id = entry.runtimeId
    if (!id) {
      errors.push(`${CATALOG}: an entry has no runtimeId`)
      continue
    }
    if (seen.has(id)) errors.push(`${id}: duplicate runtimeId`)
    seen.add(id)

    if (!OWNERSHIP_MODES.has(entry.ownership)) {
      errors.push(`${id}: ownership must be managed | system | remote`)
    }
    if (!Array.isArray(entry.presetIds)) errors.push(`${id}: presetIds must be an array`)
    if (!entry.displayName) errors.push(`${id}: missing displayName`)
    if (!entry.protocol) errors.push(`${id}: missing protocol`)
    if (!entry.transport) errors.push(`${id}: missing transport`)
    if (!entry.sandbox || typeof entry.sandbox.required !== "boolean") {
      errors.push(`${id}: missing sandbox.required`)
    }

    if (entry.ownership === "system" && !entry.systemCommand) {
      errors.push(`${id}: a system runtime must name the command it launches`)
    }
    if (entry.ownership === "remote" && entry.systemCommand) {
      errors.push(`${id}: a remote runtime launches nothing locally but names a systemCommand`)
    }
    if (entry.ownership !== "remote" && !entry.versionProbe) {
      errors.push(`${id}: a locally-launched runtime must declare how to read its version`)
    }
    if (entry.versionProbe) {
      if (!Array.isArray(entry.versionProbe.args)) errors.push(`${id}: versionProbe.args missing`)
      if (!entry.versionProbe.parser) errors.push(`${id}: versionProbe.parser missing`)
      if (!(entry.versionProbe.timeoutMs > 0)) {
        // An unbounded probe hangs the connect path rather than failing it.
        errors.push(`${id}: versionProbe.timeoutMs must be a positive bound`)
      }
    }
    if (entry.certifiedVersions?.length && !entry.supportedRange) {
      errors.push(`${id}: certifiedVersions without a supportedRange to sit inside`)
    }
    for (const version of entry.certifiedVersions ?? []) {
      if (!EXACT_VERSION.test(version)) {
        errors.push(`${id}: certified version "${version}" is not an exact version`)
      }
    }
  }
  return errors
}

export function checkCoverage(catalog, presetsSource) {
  const errors = []
  let shipped
  try {
    shipped = new Set(shippedPresetIds(presetsSource))
  } catch (error) {
    return [`cannot determine shipped presets: ${error.message}`]
  }
  const claimed = new Map()

  for (const entry of catalog.runtimes) {
    for (const presetId of entry.presetIds ?? []) {
      if (claimed.has(presetId)) {
        errors.push(
          `preset "${presetId}" is claimed by both ${claimed.get(presetId)} and ${entry.runtimeId}`
        )
      }
      claimed.set(presetId, entry.runtimeId)
      if (!shipped.has(presetId)) {
        errors.push(`${entry.runtimeId}: names preset "${presetId}", which the app does not ship`)
      }
    }
  }

  for (const presetId of shipped) {
    if (!claimed.has(presetId)) {
      // A preset with no catalog entry has no version policy, no install story
      // and no uninstall story.
      errors.push(`preset "${presetId}" has no runtime catalog entry`)
    }
  }
  return errors
}

/** The command-line words of one install method, or `null` for an unknown kind. */
function installWords(method) {
  switch (method.kind) {
    case "npm":
      return [method.package]
    case "brew":
      return [method.formula]
    case "uv":
      return [method.package, ...(method.args ?? [])]
    case "script":
      return [method.url, ...Object.values(method.env ?? {})]
    default:
      return null
  }
}

export function checkInstall(catalog) {
  const errors = []
  for (const entry of catalog.runtimes) {
    const id = entry.runtimeId
    if (entry.ownership === "system" && !String(entry.docsUrl ?? "").startsWith("https://")) {
      errors.push(`${id}: a runtime the user installs needs an https docsUrl`)
    }
    if (entry.install === undefined) continue
    if (entry.ownership !== "system") {
      errors.push(`${id}: only a system runtime is installed by the user`)
    }
    if (!Array.isArray(entry.install) || entry.install.length === 0) {
      errors.push(`${id}: install must be a non-empty array, or absent`)
      continue
    }
    for (const [index, method] of entry.install.entries()) {
      const at = `${id}: install[${index}]`
      const words = installWords(method)
      if (!words) {
        errors.push(`${at}: unknown kind "${method.kind}"`)
        continue
      }
      for (const word of words) {
        if (typeof word !== "string" || !COMMAND_WORD.test(word)) {
          errors.push(`${at}: "${word}" cannot be put on a command line as it is`)
        }
      }
      if (method.kind !== "script") continue
      if (!String(method.url).startsWith("https://")) {
        errors.push(`${at}: the script is not served over https`)
      }
      if (!["sh", "bash"].includes(method.shell)) errors.push(`${at}: shell must be sh or bash`)
      for (const name of Object.keys(method.env ?? {})) {
        if (!ENV_NAME.test(name)) errors.push(`${at}: "${name}" is not a variable name`)
      }
    }
  }
  return errors
}

export function checkWaivers(catalog) {
  const errors = []
  const waivers = catalog.unpinnedLaunchWaivers?.runtimes
  if (!waivers || typeof waivers !== "object") {
    return [`${CATALOG}: missing unpinnedLaunchWaivers.runtimes`]
  }

  const unpinned = new Set()
  for (const entry of catalog.runtimes) {
    if (entry.systemCommand && isPackageRunner(entry.systemCommand)) {
      unpinned.add(entry.runtimeId)
    }
  }

  for (const runtimeId of unpinned) {
    const reason = waivers[runtimeId]
    if (!reason) {
      errors.push(
        `${runtimeId}: launches through a resolving package runner with no waiver — ` +
          `launch an installed program instead, or record why that is not possible yet`
      )
    } else if (String(reason).trim().length < 20) {
      errors.push(`${runtimeId}: waiver reason is too short to be a reason`)
    }
  }

  for (const runtimeId of Object.keys(waivers)) {
    if (!unpinned.has(runtimeId)) {
      // The list may only shrink. A stale row hides a hole that was closed.
      errors.push(`${runtimeId}: waived but no longer launches unpinned — remove the waiver`)
    }
  }
  return errors
}

export function checkLaunchParity(catalog, policy) {
  const errors = []
  const binaries = new Set(policy.binaryAllowlist?.commands ?? [])
  const packages = new Set(policy.npxPackageAllowlist?.packages ?? [])

  for (const entry of catalog.runtimes) {
    const command = entry.systemCommand
    if (!command) continue

    if (entry.bundledBridgeId !== undefined) {
      const bridge = policy.bundledNodeBridges?.[entry.bundledBridgeId]
      if (
        entry.bundledBridgeId !== "codebuff" ||
        command !== "node" ||
        entry.protocol !== "codebuff-sdk" ||
        !(entry.presetIds ?? []).includes("codebuff") ||
        (entry.launchArgs ?? []).length !== 0 ||
        bridge?.file !== "codebuff.cjs" ||
        JSON.stringify(bridge?.args) !== JSON.stringify(["--cognia-codebuff-bridge"])
      ) {
        errors.push(`${entry.runtimeId}: invalid verified bundled Node bridge launch`)
      }
      continue
    }

    if (!isPackageRunner(command)) {
      if (!binaries.has(baseCommand(command))) {
        errors.push(
          `${entry.runtimeId}: launches "${command}", which is not in the security policy's binary allowlist`
        )
      }
      continue
    }

    const target = (entry.launchArgs ?? []).find((arg) => !arg.startsWith("-"))
    if (!target) {
      errors.push(`${entry.runtimeId}: uses a package runner but names no package`)
    } else if (!packages.has(target)) {
      errors.push(
        `${entry.runtimeId}: runs package "${target}", which is not in the security policy's npx allowlist`
      )
    }
  }
  return errors
}

/**
 * Is each probe an argument vector that would actually print a version?
 *
 * `versionProbe.args` is the complete vector, because appending `--version` to
 * `launchArgs` starts the agent for most runtimes here — `--acp`, `acp`,
 * `exec` and `--mode rpc` are all launch modes. Two ways to get that wrong are
 * checkable: probing a different package than the one that launches (the
 * version shown would not be the version that runs), and repeating a launch
 * mode flag inside the probe (which starts the agent and hangs until the
 * timeout).
 */
export function checkProbes(catalog) {
  const errors = []

  for (const entry of catalog.runtimes) {
    const probe = entry.versionProbe
    if (!probe) continue

    const args = probe.args ?? []
    if (args.length === 0) {
      errors.push(
        `${entry.runtimeId}: versionProbe.args is empty — running the bare command starts the agent`
      )
    }

    const command = entry.systemCommand
    if (!command) {
      if (entry.ownership !== "managed") {
        errors.push(
          `${entry.runtimeId}: declares a version probe but names no command to run it against`
        )
      }
      continue
    }

    if (isPackageRunner(command)) {
      const launched = (entry.launchArgs ?? []).find((arg) => !arg.startsWith("-"))
      const probed = args.find((arg) => !arg.startsWith("-"))
      if (launched && probed !== launched) {
        errors.push(
          `${entry.runtimeId}: probes package "${probed ?? "(none)"}" but launches "${launched}" — ` +
            "the version reported would not be the version that runs"
        )
      }
    }

    for (const arg of entry.launchArgs ?? []) {
      if (!arg.startsWith("-") || RUNNER_FLAGS.has(arg)) continue
      if (args.includes(arg)) {
        errors.push(
          `${entry.runtimeId}: versionProbe.args repeats the launch flag "${arg}", ` +
            "which starts the agent instead of printing a version"
        )
      }
    }
  }
  return errors
}

export function checkPlatforms(catalog) {
  const errors = []
  for (const entry of catalog.runtimes) {
    for (const platform of entry.platforms ?? []) {
      if (!KNOWN_PLATFORMS.has(platform)) {
        errors.push(`${entry.runtimeId}: unknown platform "${platform}"`)
      }
    }
    if (!Array.isArray(entry.platforms) || entry.platforms.length === 0) {
      errors.push(`${entry.runtimeId}: supports no platform at all`)
    }
    if (entry.sandbox?.windowsExceptionEligible && !(entry.platforms ?? []).includes("win32")) {
      errors.push(
        `${entry.runtimeId}: marked eligible for the Windows sandbox exception but does not support win32`
      )
    }
  }
  return errors
}

export function checkBundleClassification(catalog, pins) {
  return unclassifiedCatalogRuntimes(pins, catalog).map(
    (id) =>
      `${id}: neither bundled nor marked unavailable in ${BUNDLE_PATHS.pins} ` +
      "(add a pinned distribution, or an `unavailable` entry that says why)"
  )
}

/**
 * Do the documentation pages still agree with the repository?
 *
 * `pages` maps a repository-relative `.mdx` path to its source.
 */
export function checkDocs(catalog, pages, { pathExists }) {
  const errors = []
  const expected = {
    runtimes: catalog.runtimes.length,
    presets: catalog.runtimes.flatMap((entry) => entry.presetIds ?? []).length,
    "ACP runtimes": catalog.runtimes.filter((entry) => entry.protocol === "acp").length,
  }

  for (const [page, source] of Object.entries(pages)) {
    const name = page.slice(page.lastIndexOf("/") + 1)
    const patterns = COUNT_PATTERNS[page.includes("/docs/zh/") ? "zh" : "en"]

    for (const [kind, wordings] of Object.entries(patterns)) {
      const stated = wordings.flatMap((pattern) =>
        [...source.matchAll(pattern)].map((match) => Number(match[1]))
      )
      if (stated.length === 0 && COUNT_PAGES.has(name)) {
        errors.push(`${page}: no longer states the number of ${kind} in a wording this gate reads`)
      }
      for (const count of new Set(stated)) {
        if (count !== expected[kind]) {
          errors.push(`${page}: states ${count} ${kind}, the catalog has ${expected[kind]}`)
        }
      }
    }

    const prose = source.replace(/^\s*```[\s\S]*?^\s*```/gm, "")
    const paths = [...prose.matchAll(/`([^`\n]+)`/g)]
      .map((match) => match[1])
      .filter((span) => REPO_PATH.test(span))
    if (paths.length === 0 && PATH_PAGES.has(name)) errors.push(`${page}: names no repository path`)
    for (const path of new Set(paths)) {
      if (!pathExists(path)) errors.push(`${page}: \`${path}\` does not exist`)
    }
  }
  return errors
}

export function runChecks(
  deps = {
    catalog: readJson(CATALOG),
    policy: readJson(SECURITY_POLICY),
    presetsSource: read(PRESETS_TS),
    pins: readJson(BUNDLE_PATHS.pins),
    docPages: Object.fromEntries(DOC_PAGES.map((page) => [page, read(page)])),
    pathExists: (rel) => existsSync(join(REPO_ROOT, rel)),
  }
) {
  const { catalog, policy, presetsSource, pins, docPages = {}, pathExists } = deps
  const schemaErrors = checkSchema(catalog)
  // Later checks read fields the schema check just proved are present, so a
  // schema failure short-circuits rather than producing a cascade of noise.
  if (schemaErrors.length > 0) return schemaErrors

  return [
    ...checkCoverage(catalog, presetsSource),
    ...checkInstall(catalog),
    ...checkWaivers(catalog),
    ...checkLaunchParity(catalog, policy),
    ...checkProbes(catalog),
    ...checkPlatforms(catalog),
    ...checkBundleClassification(catalog, pins),
    ...checkDocs(catalog, docPages, { pathExists }),
  ]
}

if (process.argv[1]?.endsWith("check-external-agent-runtimes.mjs")) {
  const errors = runChecks()
  if (errors.length > 0) {
    console.error("[external-agent-runtimes] the runtime catalog is not governed:\n")
    for (const error of errors) console.error(`  • ${error}`)
    console.error(
      `\n  ${CATALOG} is the source. Every shipped preset needs an entry, every\n` +
        "  install method must be a command line that runs as it is shown, every\n" +
        "  remaining unpinned launch needs a waiver with a written reason, and\n" +
        `  every runtime is bundled or marked unavailable in ${BUNDLE_PATHS.pins}.\n` +
        "  The documentation pages follow the catalog and the tree, not the reverse.\n"
    )
    process.exit(1)
  }
  const catalog = readJson(CATALOG)
  const waived = Object.keys(catalog.unpinnedLaunchWaivers.runtimes).length
  console.log(
    `[external-agent-runtimes] ok — ${catalog.runtimes.length} runtime(s), ` +
      `${catalog.runtimes.flatMap((r) => r.presetIds).length} preset(s), ` +
      `${waived} unpinned launch(es) still waived`
  )
}
