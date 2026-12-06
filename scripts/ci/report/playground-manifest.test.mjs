import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import {
  buildE2eManifest,
  buildStorybookManifest,
  createManifestCli,
  evaluateE2eShards,
} from "./playground-manifest.mjs"

test("evaluateE2eShards marks complete when all shards share one buildSha across failed-job reruns", () => {
  const result = evaluateE2eShards({
    shardRecords: [
      {
        project: "chromium",
        shard: 1,
        totalShards: 2,
        runAttempt: 1,
        buildSha: "aaa111",
        testedSha: "aaa111",
        selectionMode: "pr-gate",
        conclusion: "failure",
      },
      {
        project: "chromium",
        shard: 1,
        totalShards: 2,
        runAttempt: 2,
        buildSha: "aaa111",
        testedSha: "aaa111",
        selectionMode: "pr-gate",
        conclusion: "success",
      },
      {
        project: "chromium",
        shard: 2,
        totalShards: 2,
        runAttempt: 1,
        buildSha: "aaa111",
        testedSha: "aaa111",
        selectionMode: "pr-gate",
        conclusion: "success",
      },
      {
        project: "mobile-pixel-7",
        shard: 1,
        totalShards: 2,
        runAttempt: 1,
        buildSha: "aaa111",
        testedSha: "aaa111",
        selectionMode: "pr-gate",
        conclusion: "success",
      },
      {
        project: "mobile-pixel-7",
        shard: 2,
        totalShards: 2,
        runAttempt: 1,
        buildSha: "aaa111",
        testedSha: "aaa111",
        selectionMode: "pr-gate",
        conclusion: "success",
      },
    ],
  })

  assert.equal(result.completeness, "complete")
  assert.equal(result.missingShards.length, 0)
  assert.equal(result.buildSha, "aaa111")
  const c1 = result.shards.find((s) => s.project === "chromium" && s.shard === 1)
  assert.equal(c1.runAttempt, 2)
  assert.equal(c1.conclusion, "success")
})

test("evaluateE2eShards marks partial on missing shard or mixed buildSha", () => {
  const missing = evaluateE2eShards({
    shardRecords: [
      {
        project: "chromium",
        shard: 1,
        buildSha: "aaa111",
        testedSha: "aaa111",
        selectionMode: "pr-gate",
      },
      {
        project: "chromium",
        shard: 2,
        buildSha: "aaa111",
        testedSha: "aaa111",
        selectionMode: "pr-gate",
      },
      {
        project: "mobile-pixel-7",
        shard: 1,
        buildSha: "aaa111",
        testedSha: "aaa111",
        selectionMode: "pr-gate",
      },
    ],
  })
  assert.equal(missing.completeness, "partial")
  assert.deepEqual(missing.missingShards, ["mobile-pixel-7:2"])

  const mixedBuild = evaluateE2eShards({
    shardRecords: [
      {
        project: "chromium",
        shard: 1,
        buildSha: "aaa111",
        testedSha: "aaa111",
        selectionMode: "pr-gate",
      },
      {
        project: "chromium",
        shard: 2,
        buildSha: "bbb222",
        testedSha: "bbb222",
        selectionMode: "pr-gate",
      },
      {
        project: "mobile-pixel-7",
        shard: 1,
        buildSha: "aaa111",
        testedSha: "aaa111",
        selectionMode: "pr-gate",
      },
      {
        project: "mobile-pixel-7",
        shard: 2,
        buildSha: "aaa111",
        testedSha: "aaa111",
        selectionMode: "pr-gate",
      },
    ],
  })
  assert.equal(mixedBuild.completeness, "partial")
  assert.ok(mixedBuild.completenessNote.includes("mixed buildSha"))
})

test("manifest CLI writes build stamp, shard metadata, merged e2e manifest and storybook manifest", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "cognia-pg-manifest-"))
  try {
    const stampPath = path.join(dir, "stamp.json")
    createManifestCli().parse(
      [
        "build-stamp",
        "--out",
        stampPath,
        "--tested-sha",
        "sha-build-1",
        "--pr-head-sha",
        "sha-pr-1",
      ],
      { from: "user" }
    )
    const shardDir = path.join(dir, "shards")
    for (const [proj, shard] of [
      ["chromium", "1"],
      ["chromium", "2"],
      ["mobile-pixel-7", "1"],
      ["mobile-pixel-7", "2"],
    ]) {
      createManifestCli().parse(
        [
          "shard-meta",
          "--out",
          path.join(shardDir, `${proj}-${shard}.json`),
          "--project",
          proj,
          "--shard",
          shard,
          "--build-stamp",
          stampPath,
          "--selection-mode",
          "pr-gate",
          "--run-attempt",
          proj === "chromium" && shard === "1" ? "2" : "1",
          "--conclusion",
          "success",
        ],
        { from: "user" }
      )
    }

    const outManifest = path.join(dir, "e2e-manifest.json")
    createManifestCli().parse(
      [
        "e2e-manifest",
        "--shard-dir",
        shardDir,
        "--out",
        outManifest,
        "--run-id",
        "77",
        "--pr-number",
        "12",
      ],
      { from: "user" }
    )
    const parsed = JSON.parse(readFileSync(outManifest, "utf8"))
    assert.equal(parsed.completeness, "complete")
    assert.equal(parsed.buildSha, "sha-build-1")
    assert.equal(parsed.presentShardCount, 4)

    const selFile = path.join(dir, "quality.json")
    writeFileSync(selFile, JSON.stringify(["a.stories.tsx", "b.stories.tsx"]))
    const sbOut = path.join(dir, "sb-manifest.json")
    createManifestCli().parse(
      ["storybook-meta", "--out", sbOut, "--tested-sha", "sha-sb-1", "--selection-file", selFile],
      { from: "user" }
    )
    const sb = JSON.parse(readFileSync(sbOut, "utf8"))
    assert.equal(sb.storySelectionCount, 2)
    assert.equal(sb.source, "storybook")

    const direct = buildE2eManifest({ shardRecords: [] })
    assert.equal(direct.completeness, "empty")
    const directSb = buildStorybookManifest({ testedSha: "abc", storySelectionCount: 37 })
    assert.equal(directSb.storySelectionCount, 37)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
