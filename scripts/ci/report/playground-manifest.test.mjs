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

test("all expected shards need evidence of the same build and checkout", () => {
  const first = {
    project: "chromium",
    shard: 1,
    totalShards: 2,
    buildSha: "build-1",
    testedSha: "build-1",
    selectionMode: "pr-gate",
  }
  const second = { ...first, shard: 2 }
  for (const change of [
    { buildSha: undefined },
    { buildSha: " " },
    { testedSha: "" },
    { testedSha: "other" },
    { selectionMode: "" },
    { totalShards: 3 },
  ]) {
    const result = evaluateE2eShards({
      expectedProjects: ["chromium"],
      shardRecords: [first, { ...second, ...change }],
    })
    assert.equal(result.completeness, "partial", JSON.stringify(change))
    assert.match(result.completenessNote, /chromium:2/)
  }
  const unstamped = buildE2eManifest({
    expectedProjects: ["chromium"],
    shardRecords: [first, second].map((record) => ({ ...record, buildSha: "" })),
    fallbackTestedSha: "build-1",
  })
  assert.equal(unstamped.completeness, "partial")
  assert.equal(unstamped.buildSha, "")
  assert.match(unstamped.completenessNote, /buildSha/)
})

test("a verified earlier attempt cannot conceal a missing or conflicting latest stamp", () => {
  const record = {
    project: "chromium",
    shard: 1,
    totalShards: 1,
    runAttempt: 1,
    buildSha: "build-1",
    testedSha: "build-1",
    selectionMode: "full",
  }
  const missing = { ...record, runAttempt: 2, buildSha: "" }
  const good = { ...record, runAttempt: 2 }
  for (const shardRecords of [
    [missing, record],
    [missing, good],
    [good, missing],
  ]) {
    const result = evaluateE2eShards({
      expectedProjects: ["chromium"],
      shardsPerProject: 1,
      shardRecords,
    })
    assert.equal(result.completeness, "partial")
    assert.equal(result.buildSha, "")
  }
})

test("shard metadata never substitutes the checkout for a missing or invalid build stamp", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "cognia-stamp-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const stamp = path.join(dir, "stamp.json")
  const out = path.join(dir, "shard.json")
  const args = [
    "shard-meta",
    "--out",
    out,
    "--project",
    "chromium",
    "--shard",
    "1",
    "--tested-sha",
    "build-1",
    "--run-id",
    "77",
    "--run-attempt",
    "2",
  ]
  const valid = {
    kind: "e2e-build-stamp",
    buildSha: "build-1",
    testedSha: "build-1",
    runId: 77,
    runAttempt: 1,
  }
  const collect = (extra) => {
    createManifestCli().parse([...args, ...extra], { from: "user" })
    return JSON.parse(readFileSync(out, "utf8"))
  }
  assert.equal(collect([]).buildSha, "")
  const fromStamp = ["--build-stamp", stamp]
  assert.equal(collect(fromStamp).buildSha, "")
  for (const content of [
    "{",
    "{}",
    JSON.stringify({ ...valid, kind: "e2e-shard-meta" }),
    JSON.stringify({ ...valid, buildSha: " " }),
    JSON.stringify({ ...valid, runId: 78 }),
    JSON.stringify({ ...valid, runAttempt: null }),
    JSON.stringify({ ...valid, runAttempt: "previous" }),
    JSON.stringify({ ...valid, runAttempt: 0 }),
    JSON.stringify({ ...valid, runAttempt: 3 }),
    JSON.stringify({ ...valid, buildSha: "build-2", testedSha: "build-2" }),
  ]) {
    writeFileSync(stamp, content)
    const record = collect(fromStamp)
    assert.equal(record.buildSha, "", content)
    assert.equal(record.testedSha, "build-1")
  }
  writeFileSync(stamp, JSON.stringify(valid))
  assert.equal(collect(fromStamp).buildSha, "build-1")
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
