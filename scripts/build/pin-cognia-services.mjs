#!/usr/bin/env node
// Move the app to another cognia-labs/cognia-services revision.
//
//   pnpm cognia-services:pin <40-hex commit>
//
// 1. Fetches the commit into .cache/cognia-services, so one that GitHub does
//    not have fails before anything is written.
// 2. Writes it to integrations/cognia-services.json, Cargo.toml, package.json
//    and cli/package.json.
// 3. Lets Cargo and pnpm refresh Cargo.lock and pnpm-lock.yaml.
// 4. Runs the same checks as `pnpm cognia-services:check --services-root`, and
//    lists the contract copies the new revision changed. Copy those by hand in
//    the same commit.
// Then `pnpm install` brings node_modules to the new lockfile.

import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import {
  DEFAULT_SERVICES_ROOT,
  PACKAGE_REFERENCES,
  PIN_FILE,
  SERVICES_REPOSITORY,
  contractProblems,
  fetchPinned,
  pinProblems,
} from "../gates/check-cognia-services.mjs"

/** Where each file spells the revision, and how often. */
const SPELLINGS = {
  [PIN_FILE]: { pattern: /("revision": ")[a-f0-9]{40}(")/g, count: 1 },
  "Cargo.toml": {
    pattern: new RegExp(`(git = "https://github\\.com/${SERVICES_REPOSITORY}", rev = ")[a-f0-9]{40}(")`, "g"),
    count: 1,
  },
  ...Object.fromEntries(
    Object.entries(PACKAGE_REFERENCES).map(([manifest, names]) => [
      manifest,
      {
        pattern: new RegExp(`(${SERVICES_REPOSITORY}\\.git#)[a-f0-9]{40}(&path:)`, "g"),
        count: names.length,
      },
    ])
  ),
}

/**
 * Resolve the changed revision only; every other locked version stays. The
 * empty store makes pnpm download the tarball: it writes no integrity for one
 * that this machine's own store already has.
 */
const refreshLockfiles = (root) => {
  const run = (command, args) => execFileSync(command, args, { cwd: root, stdio: "inherit" })
  run("cargo", ["update", "--workspace"])
  const store = mkdtempSync(join(tmpdir(), "cognia-services-store-"))
  try {
    run("pnpm", [
      "install",
      "--lockfile-only",
      "--ignore-scripts",
      "--prefer-offline",
      `--store-dir=${store}`,
    ])
  } finally {
    rmSync(store, { recursive: true, force: true })
  }
}

/** Pin `revision` and return what is still wrong with the pin or the contract copies. */
export async function pinServices({
  root,
  revision,
  fetchRevision = fetchPinned,
  refresh = refreshLockfiles,
  checkContracts = contractProblems,
}) {
  if (!/^[a-f0-9]{40}$/.test(revision ?? ""))
    throw new Error(`Name the full 40-hex commit of ${SERVICES_REPOSITORY}, got ${revision}`)
  const servicesRoot = resolve(root, DEFAULT_SERVICES_ROOT)
  await fetchRevision(revision, servicesRoot)

  // Every file is read and matched before the first is written.
  const edits = []
  for (const [file, { pattern, count }] of Object.entries(SPELLINGS)) {
    const text = await readFile(resolve(root, file), "utf8")
    const found = text.match(pattern)?.length ?? 0
    if (found !== count)
      throw new Error(`${file} names ${SERVICES_REPOSITORY} ${found} times, expected ${count}`)
    edits.push([resolve(root, file), text.replace(pattern, `$1${revision}$2`)])
  }
  for (const [path, text] of edits) await writeFile(path, text)

  await refresh(root)
  return [...(await pinProblems(root)), ...(await checkContracts(root, servicesRoot))]
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const revision = process.argv[2]
  const problems = await pinServices({ root: process.cwd(), revision })
  for (const problem of problems) console.error(`✗ ${problem}`)
  if (problems.length) {
    console.error(`The pin is written. Resolve the ${problems.length} problems above in the same commit.`)
    process.exit(1)
  }
  console.log(`cognia-services pinned to ${revision}. Run \`pnpm install\` to install it.`)
}
