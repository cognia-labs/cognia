/**
 * Hand the public status page to cognia-services as an artifact (ADR-0211).
 *
 *   node scripts/ci/publish-status-site.mjs pack <site> <directory>
 *   node scripts/ci/publish-status-site.mjs publish <directory>
 *
 * `pack` archives what `scripts/build/build-status-site.mjs` built. `publish`
 * adds the archive to the `status-site` branch, in a folder named by its
 * SHA-256, and prints the pin that cognia-services commits. A published folder
 * is never replaced, so a pin keeps its bytes and an older pin is a rollback.
 *
 * `publish` writes its commit without a working tree: nothing it does reaches
 * the checkout or its index.
 */
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export const BRANCH = "status-site"
export const ARCHIVE = "status-site.tar.gz"
const SITE_MANIFEST = "status-asset-manifest.json"
const REF = `refs/heads/${BRANCH}`

/**
 * @param {string} site a directory `build-status-site.mjs` wrote
 * @param {string} directory where the archive goes
 * @returns {string} the archive
 */
export function packStatusSite(site, directory) {
  const manifest = JSON.parse(fs.readFileSync(path.join(site, SITE_MANIFEST), "utf8"))
  if (manifest.crawl !== true) {
    throw new Error(
      `${site} was built with --no-crawl, so it misses the files only a browser asks for`
    )
  }
  fs.mkdirSync(directory, { recursive: true })
  const archive = path.join(directory, ARCHIVE)
  const files = manifest.files.map((file) => file.path.slice(1))
  execFileSync("tar", ["-czf", archive, "-C", site, SITE_MANIFEST, "_headers", ...files], {
    // macOS would add a second entry for every file with extended attributes.
    env: { ...process.env, COPYFILE_DISABLE: "1" },
    stdio: ["ignore", "ignore", "inherit"],
  })
  return archive
}

/**
 * @param {string} root a checkout whose `origin` receives the branch
 * @param {string} archive
 * @param {{ repository: string, revision: string }} source where the page was built from
 * @returns {{ repository: string, revision: string, sha256: string, url: string }} the pin
 */
export function publishStatusSite(root, archive, { repository, revision }) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? "") || !/^[a-f0-9]{40}$/.test(revision ?? "")) {
    throw new Error("the status site needs the repository and the 40-hex commit it was built from")
  }
  const git = (args, env = {}) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "inherit"],
    }).trim()

  const sha256 = createHash("sha256").update(fs.readFileSync(archive)).digest("hex")
  const file = `${sha256}/${ARCHIVE}`
  const pin = (commit) => ({
    repository,
    revision,
    sha256,
    url: `https://raw.githubusercontent.com/${repository}/${commit}/${file}`,
  })

  const parent = branchExists(root) ? fetchBranch(git) : null
  if (parent && git(["ls-tree", "--name-only", parent, file])) return pin(parent)

  const index = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "status-site-")), "index")
  try {
    const env = { GIT_INDEX_FILE: index }
    if (parent) git(["read-tree", parent], env)
    const blob = git(["hash-object", "-w", "--no-filters", path.resolve(archive)])
    git(["update-index", "--add", "--cacheinfo", `100644,${blob},${file}`], env)
    const commit = git([
      "-c",
      "user.name=github-actions[bot]",
      "-c",
      "user.email=41898282+github-actions[bot]@users.noreply.github.com",
      "commit-tree",
      git(["write-tree"], env),
      ...(parent ? ["-p", parent] : []),
      "-m",
      `Status page built from ${repository}@${revision}`,
    ])
    git(["push", "--quiet", "origin", `${commit}:${REF}`])
    return pin(commit)
  } finally {
    fs.rmSync(path.dirname(index), { recursive: true, force: true })
  }
}

/** Whether `origin` has the branch. A remote that does not answer is an error. */
function branchExists(root) {
  const result = spawnSync("git", ["ls-remote", "--exit-code", "--heads", "origin", REF], {
    cwd: root,
    encoding: "utf8",
  })
  if (result.status === 0) return true
  if (result.status === 2) return false
  throw new Error(`origin did not say whether it has ${BRANCH}:\n${result.stderr}`)
}

function fetchBranch(git) {
  git(["fetch", "--quiet", "--no-tags", "--depth=1", "origin", REF])
  return git(["rev-parse", "FETCH_HEAD"])
}

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2)
  if (command === "pack" && args.length === 2) {
    console.log(`packed ${packStatusSite(...args)}`)
  } else if (command === "publish" && args.length === 1) {
    const pin = publishStatusSite(process.cwd(), path.join(args[0], ARCHIVE), {
      repository: process.env.GITHUB_REPOSITORY,
      revision: process.env.GITHUB_SHA,
    })
    const text = JSON.stringify(pin, null, 2)
    console.log(text)
    if (process.env.GITHUB_STEP_SUMMARY) {
      fs.appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        `Pin this in cognia-services as \`integrations/status-site.json\`:\n\n\`\`\`json\n${text}\n\`\`\`\n`
      )
    }
  } else {
    throw new Error("Usage: publish-status-site.mjs pack <site> <directory> | publish <directory>")
  }
}
