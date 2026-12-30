import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import { ARCHIVE, BRANCH, packStatusSite, publishStatusSite } from "./publish-status-site.mjs"

const SOURCE = { repository: "example/app", revision: "a".repeat(40) }

function scratch(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "publish-status-site-"))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  return directory
}

const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()

/** A built status site, as `build-status-site.mjs` leaves it in a destination. */
function builtSite(directory, page, { crawl = true } = {}) {
  const site = path.join(directory, "site")
  fs.rmSync(site, { recursive: true, force: true })
  const files = { "status/index.html": page, "_next/static/chunks/[id].js": "chunk" }
  for (const [file, content] of Object.entries({ ...files, _headers: "/*\n", ".gitkeep": "" })) {
    fs.mkdirSync(path.dirname(path.join(site, file)), { recursive: true })
    fs.writeFileSync(path.join(site, file), content)
  }
  fs.writeFileSync(
    path.join(site, "status-asset-manifest.json"),
    JSON.stringify({ crawl, files: Object.keys(files).map((file) => ({ path: `/${file}` })) })
  )
  return site
}

/** A checkout with one commit, and the bare repository it calls `origin`. */
function checkoutWithOrigin(directory) {
  const origin = path.join(directory, "origin.git")
  const checkout = path.join(directory, "checkout")
  git(directory, "init", "--quiet", "--bare", origin)
  git(directory, "init", "--quiet", checkout)
  git(checkout, "remote", "add", "origin", origin)
  fs.writeFileSync(path.join(checkout, "tracked.txt"), "tracked")
  git(checkout, "add", "tracked.txt")
  const identity = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"]
  git(checkout, ...identity, "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "one")
  return { origin, checkout }
}

test("packs exactly the files the site's own manifest names", (t) => {
  const directory = scratch(t)
  const archive = packStatusSite(builtSite(directory, "<p>1</p>"), path.join(directory, "out"))
  assert.deepEqual(
    execFileSync("tar", ["-tzf", archive], { encoding: "utf8" }).trim().split("\n").sort(),
    ["_headers", "_next/static/chunks/[id].js", "status-asset-manifest.json", "status/index.html"]
  )
})

test("refuses a site that no browser has loaded", (t) => {
  const directory = scratch(t)
  const site = builtSite(directory, "<p>1</p>", { crawl: false })
  assert.throws(() => packStatusSite(site, path.join(directory, "out")), /--no-crawl/)
})

test("publishes each archive under its digest and never replaces one", (t) => {
  const directory = scratch(t)
  const { origin, checkout } = checkoutWithOrigin(directory)
  const pack = (name, page) =>
    packStatusSite(builtSite(directory, page), path.join(directory, name))
  const published = (commit, file) =>
    execFileSync("git", ["show", `${commit}:${file}`], { cwd: origin, maxBuffer: 1 << 24 })
  const digest = (bytes) => createHash("sha256").update(bytes).digest("hex")
  const head = () => git(origin, "rev-parse", `refs/heads/${BRANCH}`)

  const archive = pack("one", "<p>1</p>")
  const first = publishStatusSite(checkout, archive, SOURCE)
  const firstCommit = head()
  assert.deepEqual(first, {
    ...SOURCE,
    sha256: digest(fs.readFileSync(archive)),
    url: `https://raw.githubusercontent.com/example/app/${firstCommit}/${first.sha256}/${ARCHIVE}`,
  })
  assert.equal(digest(published(firstCommit, `${first.sha256}/${ARCHIVE}`)), first.sha256)
  assert.equal(git(origin, "rev-list", "--count", firstCommit), "1", "no app history on the branch")

  const second = publishStatusSite(checkout, pack("two", "<p>2</p>"), SOURCE)
  assert.notEqual(second.sha256, first.sha256)
  assert.equal(git(origin, "rev-parse", `${head()}^`), firstCommit)
  assert.equal(digest(published(head(), `${first.sha256}/${ARCHIVE}`)), first.sha256)

  const before = head()
  assert.equal(publishStatusSite(checkout, archive, SOURCE).sha256, first.sha256)
  assert.equal(head(), before, "bytes that are already there make no commit")

  assert.equal(git(checkout, "status", "--porcelain"), "")
  assert.equal(git(checkout, "ls-files"), "tracked.txt")
})

test("a remote that does not answer is not taken for a missing branch", (t) => {
  const directory = scratch(t)
  const { checkout } = checkoutWithOrigin(directory)
  const archive = packStatusSite(builtSite(directory, "<p>1</p>"), path.join(directory, "out"))
  git(checkout, "remote", "set-url", "origin", path.join(directory, "gone.git"))
  assert.throws(() => publishStatusSite(checkout, archive, SOURCE), /did not say whether/)
  assert.throws(
    () => publishStatusSite(checkout, archive, { ...SOURCE, revision: undefined }),
    /40-hex commit/
  )
})
