import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"

import {
  APP_RELEASE_NOTES_GENERATED_PATH,
  APP_STORE_MAX_CHARS,
  GOOGLE_PLAY_MAX_CHARS,
  buildAppReleaseNotes,
  compareSemver,
  loadCuratedReleaseNotes,
  loadUpdaterNotesForVersion,
  renderGitHubReleaseBody,
  renderStoreNotes,
  renderUpdaterNotes,
  validateChangesets,
  validateReleaseNotes,
} from "./release-notes.mjs"
import { entryProblems, hostEntries } from "./update-catalog.mjs"

function sampleNote(overrides = {}) {
  return {
    schemaVersion: 1,
    version: "1.2.0",
    channel: "stable",
    releasedAt: "2026-12-12",
    status: "published",
    platforms: ["desktop", "macos", "windows", "linux", "ios", "android"],
    criticality: "recommended",
    compatibility: {
      breaking: false,
      migrationSteps: {
        en: ["Back up custom MCP scripts before upgrading."],
        zh: ["升级前请备份自定义 MCP 脚本。"],
      },
      rollbackGuide: {
        en: "Reinstall 1.1.0 from GitHub Releases.",
        zh: "可从 GitHub Releases 重新安装 1.1.0。",
      },
    },
    title: {
      en: "Cognia 1.2.0 — Unified Releases",
      zh: "Cognia 1.2.0 — 统一发布体系",
    },
    summary: {
      en: "Unified release notes across desktop, mobile, website, and signed update catalog.",
      zh: "统一桌面端、移动端、官网与签名更新目录的发布说明。",
    },
    highlights: [
      {
        id: "unifiedNotes",
        category: "added",
        audience: "user",
        platforms: ["desktop", "ios", "android"],
        title: { en: "Unified release notes", zh: "统一发布说明" },
        description: {
          en: "Every surface now reads from the same curated bilingual record.",
          zh: "各端统一读取同一份审核后的双语发布记录。",
        },
      },
      {
        id: "playFix",
        category: "fixed",
        audience: "user",
        platforms: ["android"],
        title: { en: "Exact Play update matching", zh: "精确匹配 Play 更新版本" },
        description: {
          en: "Android no longer pairs a store version with notes from a newer catalog entry.",
          zh: "Android 不再把商店候选与更新目录中更高版本的说明错配。",
        },
      },
    ],
    knownIssues: [{ en: "None reported.", zh: "暂无已知问题。" }],
    provenance: { tag: "v1.2.0", previousTag: "v1.1.0", changesetCount: 12 },
    ...overrides,
  }
}

describe("compareSemver", () => {
  it("follows SemVer 2.0.0 numeric prerelease ordering", () => {
    assert.equal(compareSemver("1.0.0-beta.2", "1.0.0-beta.10"), -1)
    assert.equal(compareSemver("1.0.0-alpha.1", "1.0.0-alpha.beta"), -1)
    assert.equal(compareSemver("1.0.0-alpha", "1.0.0-alpha.1"), -1)
    assert.equal(compareSemver("1.0.0", "1.0.0-rc.9"), 1)
    assert.equal(compareSemver("v1.0.0+build.1", "1.0.0+build.2"), 0)
  })
})

describe("validateChangesets", () => {
  it("passes on the real repository", () => {
    const result = validateChangesets()
    assert.deepEqual(result.errors, [])
    assert.ok(result.total > 0)
  })

  it("rejects unknown workspace package names and malformed frontmatter", () => {
    const dir = mkdtempSync(join(tmpdir(), "cognia-cs-validate-"))
    try {
      writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "cognia-next" }))
      writeFileSync(join(dir, "pnpm-workspace.yaml"), "packages:\n  - 'packages/*'\n")
      mkdirSync(join(dir, "packages", "sdk"), { recursive: true })
      writeFileSync(
        join(dir, "packages", "sdk", "package.json"),
        JSON.stringify({ name: "@cognia/sdk" })
      )
      mkdirSync(join(dir, ".changeset"), { recursive: true })
      writeFileSync(
        join(dir, ".changeset", "good.md"),
        '---\n"cognia-next": patch\n---\n\nGood fix.\n'
      )
      writeFileSync(
        join(dir, ".changeset", "bad-pkg.md"),
        '---\n"cognia": patch\n---\n\nWrong pkg.\n'
      )
      writeFileSync(
        join(dir, ".changeset", "empty-body.md"),
        '---\n"@cognia/sdk": minor\n---\n\n   \n'
      )

      const result = validateChangesets(dir)
      assert.equal(result.total, 3)
      assert.equal(result.errors.length, 2)
      assert.match(result.errors[0], /bad-pkg\.md.*unknown workspace package "cognia"/)
      assert.match(result.errors[1], /empty-body\.md.*empty changeset body/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("curated release notes validation and rendering", () => {
  it("validates the real repository curated notes", () => {
    const result = validateReleaseNotes()
    assert.deepEqual(result.errors, [])
    assert.ok(result.notes.some((n) => n.version === "0.1.0"))
  })

  it("renders GitHub release markdown with bilingual section and links", () => {
    const body = renderGitHubReleaseBody(sampleNote())
    assert.match(body, /^## Cognia 1\.2\.0 — Unified Releases \(2026-12-12\)/)
    assert.match(body, /### Added/)
    assert.match(body, /### Fixed/)
    assert.match(body, /<!-- cognia-notes:zh:start -->/)
    assert.match(body, /### 迁移步骤/)
    assert.match(body, /https:\/\/cognia\.cn\/changelog\/v1\.2\.0/)
    assert.match(body, /compare\/v1\.1\.0\.\.\.v1\.2\.0/)
  })

  it("renders concise updater notes identically across locales", () => {
    const en = renderUpdaterNotes(sampleNote(), "en")
    const zh = renderUpdaterNotes(sampleNote(), "zh")
    assert.match(en, /Unified release notes/)
    assert.match(zh, /统一发布说明/)
    assert.ok(!en.includes("<!--"))
  })

  it("enforces App Store (4000) and Google Play (500) store note limits", () => {
    const hugeHighlights = Array.from({ length: 40 }, (_, i) => ({
      id: `item${i}`,
      category: "added",
      audience: "user",
      title: {
        en: `Feature highlight number ${i} with descriptive text`,
        zh: `功能亮点第 ${i} 项详细说明`,
      },
      description: {
        en: "Detailed user-facing release notes description that would exceed Play 500 chars if uncondensed.",
        zh: "详细的用户侧发布说明正文内容，若不压缩将超出 Google Play 五百字符上限。",
      },
    }))
    const store = renderStoreNotes(sampleNote({ highlights: hugeHighlights }))
    assert.ok(store.ios.en.length > 0 && store.ios.en.length <= APP_STORE_MAX_CHARS)
    assert.ok(store.ios.zh.length > 0 && store.ios.zh.length <= APP_STORE_MAX_CHARS)
    assert.ok(store.android.en.length > 0 && store.android.en.length <= GOOGLE_PLAY_MAX_CHARS)
    assert.ok(store.android.zh.length > 0 && store.android.zh.length <= GOOGLE_PLAY_MAX_CHARS)
  })

  it("rejects mismatched tag, retracted release, and channel mismatch", () => {
    const dir = mkdtempSync(join(tmpdir(), "cognia-notes-validate-"))
    try {
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({ name: "cognia-next", version: "1.2.0" })
      )
      mkdirSync(join(dir, "releases", "notes"), { recursive: true })
      writeFileSync(
        join(dir, "releases", "notes", "1.2.0.json"),
        JSON.stringify(sampleNote({ status: "retracted", retractionReason: "Regression" }))
      )
      const retracted = validateReleaseNotes(dir, { requireTag: "v1.2.0" })
      assert.ok(retracted.errors.some((e) => /retracted/.test(e)))

      const missing = validateReleaseNotes(dir, { requireTag: "v2.0.0" })
      assert.ok(missing.errors.some((e) => /does not match root package\.json/.test(e)))
      assert.ok(missing.errors.some((e) => /Missing curated release notes/.test(e)))

      writeFileSync(
        join(dir, "releases", "notes", "1.3.0-beta.1.json"),
        JSON.stringify(sampleNote({ version: "1.3.0-beta.1", channel: "stable" }))
      )
      const badChannel = loadCuratedReleaseNotes(dir)
      assert.ok(badChannel.errors.some((e) => /cannot declare channel "stable"/.test(e)))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("builds offline app release notes excluding drafts and retracted releases", () => {
    const list = buildAppReleaseNotes([
      sampleNote({ version: "1.3.0", status: "draft" }),
      sampleNote({ version: "1.2.0", status: "published" }),
      sampleNote({ version: "1.1.0", status: "retracted", retractionReason: "Pulled" }),
    ])
    assert.equal(list.length, 1)
    assert.equal(list[0].version, "1.2.0")
    assert.deepEqual(list[0].highlightKeys, ["unifiedNotes", "playFix"])
    assert.equal(list[0].changelogUrl, "https://cognia.cn/changelog/v1.2.0")
  })

  it("keeps curated release notes, updater notes, signed catalog entries, and in-app feed aligned end to end (P06)", () => {
    const { note, updaterNotes, githubBody } = loadUpdaterNotesForVersion("0.1.0")
    assert.equal(note.version, "0.1.0")
    assert.ok(updaterNotes.length > 0)
    assert.match(githubBody, /<!-- cognia-notes:zh:start -->/)

    // Signed catalog accepts the exact canonical updater notes.
    const catalogEntries = hostEntries({
      version: note.version,
      channel: note.channel,
      target: "darwin-arm64",
      releasedAt: `${note.releasedAt}T00:00:00Z`,
      criticality: note.criticality,
      releaseNotes: updaterNotes,
      contractVersion: 3,
      catalogHash: "a".repeat(64),
      sourceRevision: "3f2a9c1d8e7b6a5f4e3d2c1b0a9f8e7d6c5b4a39",
      archive: {
        url: "https://github.com/cognia-labs/cognia/releases/download/v0.1.0/cognia-host-0.1.0-darwin-arm64.tar.gz",
        sha256: "b".repeat(64),
        sizeBytes: 1024,
      },
    })
    assert.deepEqual(entryProblems(catalogEntries), [])

    // In-app generated JSON stays aligned with the curated record.
    const appFeed = JSON.parse(
      readFileSync(new URL(`../../${APP_RELEASE_NOTES_GENERATED_PATH}`, import.meta.url), "utf8")
    )
    const entry = appFeed.find((item) => item.version === "0.1.0")
    assert.ok(entry)
    assert.equal(entry.date, note.releasedAt.slice(0, 10))
    assert.deepEqual(entry.summary, note.summary)
  })
})
