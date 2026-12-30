import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, it } from "node:test"
import { parse } from "yaml"

import {
  desktopInstallerNames,
  REQUIRED_UPDATER_PLATFORMS,
  shouldMarkLatest,
  standaloneCliAssetNames,
  verifyDraftReleaseCompleteness,
  verifyUpdaterManifest,
} from "./release-publish-gate.mjs"

function validManifest(overrides = {}) {
  return {
    version: "1.2.0",
    pub_date: "2026-12-12T00:00:00Z",
    notes: "Reviewed release notes",
    platforms: Object.fromEntries(
      REQUIRED_UPDATER_PLATFORMS.map((key) => [
        key,
        {
          url: `https://github.com/cognia-labs/cognia/releases/download/v1.2.0/cognia-${key}.tar.gz`,
          signature: "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZQo=",
        },
      ])
    ),
    ...overrides,
  }
}

describe("verifyUpdaterManifest (G03, G14)", () => {
  it("passes when version, notes, and all 4 desktop platforms are complete", () => {
    assert.deepEqual(
      verifyUpdaterManifest(validManifest(), {
        expectedVersion: "1.2.0",
        expectedNotes: "Reviewed release notes",
      }),
      []
    )
  })

  it("rejects empty notes, mismatched notes, or missing desktop platform from concurrent upload drop", () => {
    assert.ok(
      verifyUpdaterManifest(validManifest({ notes: "   " }), { expectedVersion: "1.2.0" }).some(
        (p) => /notes must not be empty/.test(p)
      )
    )
    assert.ok(
      verifyUpdaterManifest(validManifest({ notes: "Wrong" }), {
        expectedVersion: "1.2.0",
        expectedNotes: "Reviewed release notes",
      }).some((p) => /do not match/.test(p))
    )
    const missingMac = validManifest()
    delete missingMac.platforms["darwin-aarch64"]
    assert.ok(
      verifyUpdaterManifest(missingMac, { expectedVersion: "1.2.0" }).some((p) =>
        /missing required updater platform "darwin-aarch64"/.test(p)
      )
    )
  })
})

describe("shouldMarkLatest (G09)", () => {
  it("never marks prereleases as latest", () => {
    assert.equal(shouldMarkLatest("v2.0.0-beta.1", []), false)
    assert.equal(shouldMarkLatest("v2.0.0-rc.1", [{ tagName: "v1.0.0", isDraft: false }]), false)
  })

  it("refuses to mark an older backport tag as latest when a newer stable exists", () => {
    const existing = [
      { tagName: "v1.1.0", isDraft: false, isPrerelease: false },
      { tagName: "v2.0.0-beta.1", isDraft: false, isPrerelease: true },
    ]
    assert.equal(shouldMarkLatest("v1.0.1", existing), false)
    assert.equal(shouldMarkLatest("v1.1.0", existing), true)
    assert.equal(shouldMarkLatest("v1.2.0", existing), true)
  })
})

describe("verifyDraftReleaseCompleteness (G04, G14)", () => {
  it("requires draft state and every promised asset group before publishing", () => {
    const fullAssets = [
      "latest.json",
      "cognia-1.2.0.apk",
      "cognia-1.2.0.apk.sha256",
      ...standaloneCliAssetNames(),
      "cognia-host-1.2.0-darwin-arm64.tar.gz",
      "cognia-host-1.2.0-darwin-arm64.tar.gz.sha256",
      "cognia-host-1.2.0-darwin-x64.tar.gz",
      "cognia-host-1.2.0-darwin-x64.tar.gz.sha256",
      "cognia-host-1.2.0-linux-x64.tar.gz",
      "cognia-host-1.2.0-linux-x64.tar.gz.sha256",
      "cognia-host-1.2.0-linux-arm64.tar.gz",
      "cognia-host-1.2.0-linux-arm64.tar.gz.sha256",
      "checksums.txt",
      "cognia-aarch64-apple-darwin.tar.gz",
      "cognia-x86_64-apple-darwin.tar.gz",
      "cognia-x86_64-unknown-linux-gnu.tar.gz",
      "cognia-aarch64-unknown-linux-gnu.tar.gz",
      "cognia-x86_64-pc-windows-msvc.tar.gz",
    ].map((name) => ({ name }))

    assert.deepEqual(
      verifyDraftReleaseCompleteness({
        release: { tagName: "v1.2.0", isDraft: true, assets: fullAssets },
        manifest: validManifest(),
        expectedTag: "v1.2.0",
        expectedNotes: "Reviewed release notes",
        requireAndroid: true,
        requireCli: true,
        requireHosts: true,
        requirePluginCli: true,
      }),
      []
    )

    const checkPluginSignatures = (assets, required) =>
      verifyDraftReleaseCompleteness({
        release: { tagName: "v1.2.0", isDraft: true, assets },
        requirePluginCli: true,
        requirePluginSignatures: required,
      })
    const signatures = fullAssets
      .filter(({ name }) => /^cognia-(aarch64|x86_64)-/.test(name))
      .map(({ name }) => ({ name: `${name}.sig` }))
    assert.equal(checkPluginSignatures(fullAssets, true).length, 5)
    assert.deepEqual(checkPluginSignatures([...fullAssets, ...signatures], true), [])
    for (const missing of signatures) {
      const partial = [...fullAssets, ...signatures.filter((signature) => signature !== missing)]
      assert.ok(checkPluginSignatures(partial, true).some((p) => p.includes(missing.name)))
      assert.ok(checkPluginSignatures(partial, false).length > 0)
    }

    // Already-published release fails closed unless explicitly allowed.
    const live = verifyDraftReleaseCompleteness({
      release: { tagName: "v1.2.0", isDraft: false, assets: fullAssets },
      manifest: validManifest(),
      expectedTag: "v1.2.0",
    })
    assert.ok(live.some((p) => /already published/.test(p)))

    // Missing host archive fails closed.
    const missingHost = verifyDraftReleaseCompleteness({
      release: {
        tagName: "v1.2.0",
        isDraft: true,
        assets: fullAssets.filter((a) => !a.name.includes("linux-arm64")),
      },
      manifest: validManifest(),
      expectedTag: "v1.2.0",
      requireHosts: true,
    })
    assert.ok(missingHost.some((p) => /host archive for linux-arm64/.test(p)))
  })
})

describe("desktop and standalone CLI assets (B14)", () => {
  const API = "https://api.github.com/repos/cognia-labs/cognia/releases/assets"
  const UPDATER_FILES = {
    "darwin-x86_64": "Cognia_1.2.0_x64.app.tar.gz",
    "darwin-aarch64": "Cognia_1.2.0_aarch64.app.tar.gz",
    "windows-x86_64": "Cognia_1.2.0_x64-setup.exe",
    "linux-x86_64": "Cognia_1.2.0_amd64.AppImage",
  }
  const names = [
    ...new Set([
      "latest.json",
      ...desktopInstallerNames("1.2.0"),
      ...Object.values(UPDATER_FILES),
      ...standaloneCliAssetNames(),
    ]),
  ]
  // The shape of `gh release view --json assets` on a draft.
  const assets = names.map((name, id) => ({
    name,
    state: "uploaded",
    apiUrl: `${API}/${id}`,
    url: `https://github.com/cognia-labs/cognia/releases/download/untagged-1/${name}`,
  }))
  const manifest = validManifest({
    platforms: Object.fromEntries(
      Object.entries(UPDATER_FILES).map(([platform, name]) => [
        platform,
        {
          url: `${API}/${names.indexOf(name)}`,
          signature: "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZQo=",
        },
      ])
    ),
  })
  const problems = (attached, overrides = {}) =>
    verifyDraftReleaseCompleteness({
      release: { tagName: "v1.2.0", isDraft: true, assets: attached },
      manifest,
      expectedTag: "v1.2.0",
      requireDesktop: true,
      requireCli: true,
      ...overrides,
    })
  const without = (name) => assets.filter((asset) => asset.name !== name)

  it("accepts a release that has every file", () => {
    assert.deepEqual(problems(assets), [])
    // tauri-action once wrote browser URLs, and a draft's own differ until it is published.
    const browser = structuredClone(manifest)
    for (const [platform, name] of Object.entries(UPDATER_FILES))
      browser.platforms[platform].url =
        `https://github.com/cognia-labs/cognia/releases/download/v1.2.0/${name}`
    assert.deepEqual(problems(assets, { manifest: browser }), [])
  })

  for (const name of desktopInstallerNames("1.2.0")) {
    it(`reports the missing installer ${name}`, () => {
      assert.ok(
        problems(without(name)).includes(`draft release is missing desktop installer ${name}`)
      )
    })
  }

  for (const name of standaloneCliAssetNames()) {
    it(`reports the missing CLI file ${name}`, () => {
      assert.deepEqual(problems(without(name)), [
        `draft release is missing standalone CLI file ${name}`,
      ])
    })
  }

  for (const [platform, name] of Object.entries(UPDATER_FILES)) {
    it(`reports a ${platform} update that points at no attached file`, () => {
      const found = problems(without(name)).filter((problem) => problem.startsWith("latest.json"))
      assert.equal(found.length, 1)
      assert.match(
        found[0],
        new RegExp(`"${platform}" downloads a file the draft release does not have`)
      )
    })
  }

  it("does not take a file uploaded again under a new id for the one the manifest names", () => {
    const replaced = assets.map((asset) =>
      asset.name === UPDATER_FILES["windows-x86_64"] ? { ...asset, apiUrl: `${API}/999` } : asset
    )
    assert.equal(problems(replaced).length, 1)
  })

  it("does not count an upload that broke off", () => {
    const name = "cognia-agent-win-x64-slim.zip"
    const partial = assets.map((asset) =>
      asset.name === name ? { ...asset, state: "starter" } : asset
    )
    assert.deepEqual(problems(partial), [`draft release is missing standalone CLI file ${name}`])
  })

  it("names what this repository builds", () => {
    const at = (file) => readFileSync(new URL(`../../${file}`, import.meta.url), "utf8")
    const config = JSON.parse(at("src-tauri/tauri.conf.json"))
    assert.equal(config.bundle.targets, "all")
    for (const name of desktopInstallerNames("1.2.0"))
      assert.ok(name.startsWith(config.productName))
    const legs = parse(at(".github/workflows/build-tauri.yml")).jobs["build-tauri"].strategy.matrix
      .include
    assert.deepEqual(legs.map(({ target }) => target).sort(), [
      "aarch64-apple-darwin",
      "x86_64-apple-darwin",
      "x86_64-pc-windows-msvc",
      "x86_64-unknown-linux-gnu",
    ])
    const uploads = Object.values(parse(at(".github/workflows/release.yml")).jobs)
      .flatMap((job) => job.strategy?.matrix?.include ?? [])
      .filter(({ artifact }) => artifact?.startsWith("cognia-agent-"))
      .flatMap(({ artifact, archive }) => [
        `${artifact}.${archive}`,
        `${artifact}-slim.${archive}`,
        `${artifact}-size-report.json`,
      ])
    assert.deepEqual(standaloneCliAssetNames().sort(), uploads.sort())
  })
})

describe("release workflows contract (G03, G04, G09, G10, G13, G14)", () => {
  it("keeps tagged release in draft until all assets pass completeness and curated notes are attached", () => {
    const tauri = parse(
      readFileSync(new URL("../../.github/workflows/build-tauri.yml", import.meta.url), "utf8")
    )
    const release = parse(
      readFileSync(new URL("../../.github/workflows/release.yml", import.meta.url), "utf8")
    )

    // G03: tauri-action receives curated updater release notes into latest.json.notes
    const buildStep = tauri.jobs["build-tauri"].steps.find((s) =>
      s.uses?.startsWith("tauri-apps/tauri-action@")
    )
    assert.match(buildStep.with.releaseBody, /steps\.release-notes\.outputs\.updater_notes/)

    // G14: build-tauri verifies latest.json completeness before leaving draft
    const verifyUpdaterStep = tauri.jobs["publish-release"].steps.find(
      (s) => s.name === "Verify Tauri updater manifest completeness"
    )
    assert.ok(verifyUpdaterStep)
    assert.match(verifyUpdaterStep.run, /release-publish-gate\.mjs verify-updater/)

    // G04: release.yml keeps build-tauri draft open and finalizes only after all downstream asset jobs
    assert.equal(release.jobs["build-tauri"].with.keepDraft, true)
    const finalize = release.jobs["finalize-release"]
    assert.ok(finalize)
    for (const dep of [
      "build-tauri",
      "publish-agent-hosts",
      "publish-host-archives",
      "publish-plugin-cli",
      "publish-agent-cli",
    ]) {
      assert.ok(finalize.needs.includes(dep), `finalize-release waits on ${dep}`)
    }
    const verifyDraftStep = finalize.steps.find((s) =>
      s.run?.includes("release-publish-gate.mjs verify-draft")
    )
    assert.ok(verifyDraftStep)
    assert.match(verifyDraftStep.run, /--require-desktop/)
    assert.match(verifyDraftStep.run, /--require-android/)
    assert.match(verifyDraftStep.run, /--require-cli/)
    assert.match(verifyDraftStep.run, /--require-hosts/)
    assert.match(verifyDraftStep.run, /--require-plugin-cli/)
    assert.match(verifyDraftStep.run, /--plugin-cli-dir/)
    assert.match(verifyDraftStep.run, /gh release download .*--dir/)
    const publisher = release.jobs["publish-plugin-cli"].steps
    const signing = publisher.findIndex((s) => s.run?.includes("plugin-cli-signing.mjs"))
    const upload = publisher.findIndex((s) => s.run?.includes("gh release upload"))
    assert.ok(signing >= 0 && upload > signing)
    assert.match(publisher[signing].env.COGNIA_PLUGIN_CLI_SIGNING_KEY, /secrets\./)
    assert.equal(
      publisher[signing].env.COGNIA_PLUGIN_CLI_PUBLIC_KEY,
      verifyDraftStep.env.COGNIA_PLUGIN_CLI_PUBLIC_KEY
    )
    assert.match(publisher[upload].run, /\.tar\.gz\.sig/)
    assert.match(publisher[upload].run, /gh release view .*isDraft[\s\S]*gh release upload/)
    assert.equal(verifyDraftStep.env.COGNIA_PLUGIN_CLI_SIGNING_KEY, undefined)

    // G09: finalize-release decides --latest via SemVer gate rather than blindly
    const publishStep = finalize.steps.find((s) =>
      s.run?.includes("release-publish-gate.mjs decide-latest")
    )
    assert.ok(publishStep)
    assert.match(publishStep.run, /--notes-file/)

    // G10: Android and iOS build jobs generate localized store notes
    assert.ok(
      release.jobs["build-android"].steps.some((s) =>
        s.run?.includes("release-notes.mjs render-store-notes")
      )
    )
    assert.ok(
      release.jobs["build-ios"].steps.some((s) =>
        s.run?.includes("release-notes.mjs render-store-notes")
      )
    )

    // G13: @cognia/agent-cli is published on the tag workflow
    assert.ok(release.jobs["publish-agent-cli"])
  })
})
