import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"

import {
  preflightReleaseVersion,
  validatePlannedRootVersion,
  validatePrereleaseState,
} from "./release-version.mjs"

describe("release-version preflight (G12)", () => {
  it("rejects canary prerelease tag in .changeset/pre.json BEFORE consuming changesets", () => {
    const dir = mkdtempSync(join(tmpdir(), "cognia-pre-canary-"))
    try {
      mkdirSync(join(dir, ".changeset"), { recursive: true })
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({ name: "cognia-next", version: "0.1.0" })
      )
      writeFileSync(
        join(dir, ".changeset", "pre.json"),
        JSON.stringify({ mode: "pre", tag: "canary", initialVersions: {}, changesets: [] })
      )
      writeFileSync(join(dir, ".changeset", "one.md"), '---\n"cognia-next": patch\n---\n\nFix.\n')

      assert.throws(() => validatePrereleaseState(dir), /Unsupported prerelease tag "canary"/)
      assert.throws(
        () => preflightReleaseVersion(dir, { runStatus: () => ({ releases: [] }) }),
        /Unsupported prerelease tag "canary"/
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("allows alpha, beta, and rc prerelease tags", () => {
    for (const tag of ["alpha", "beta", "rc"]) {
      const dir = mkdtempSync(join(tmpdir(), `cognia-pre-${tag}-`))
      try {
        mkdirSync(join(dir, ".changeset"), { recursive: true })
        writeFileSync(
          join(dir, ".changeset", "pre.json"),
          JSON.stringify({ mode: "pre", tag, initialVersions: {}, changesets: [] })
        )
        assert.deepEqual(validatePrereleaseState(dir), { active: true, tag })
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }
  })

  it("rejects incompatible planned root versions before running changeset version", () => {
    assert.equal(
      validatePlannedRootVersion({
        releases: [{ name: "cognia-next", newVersion: "1.0.0-beta.2" }],
      }),
      "1.0.0-beta.2"
    )
    assert.throws(
      () =>
        validatePlannedRootVersion({
          releases: [{ name: "cognia-next", newVersion: "1.0.0-canary.1" }],
        }),
      /Unsupported Android version/
    )
  })
})
