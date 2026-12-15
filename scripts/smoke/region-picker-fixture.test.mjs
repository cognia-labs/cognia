// node --test scripts/smoke/region-picker-fixture.test.mjs
//
// The region picker's hand-test fixture: the page carries exactly the card
// the development build checks against, its script parses and only names
// elements the page has, and --report reads the picker's session lines out
// of a desktop log.

import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import vm from "node:vm"
import { after, describe, it } from "node:test"

import {
  FIXTURE_CARD,
  checkFixtureCapture,
  renderFixtureCard,
} from "../../lib/chat/region-capture-fixture-check.ts"
import {
  PLACEHOLDER,
  REVEAL_BUDGET_MS,
  ROOT,
  TEMPLATE,
  buildFixturePage,
  checklist,
  defaultLogDir,
  formatReport,
  openCommand,
  parseSessionEnd,
  parseSessions,
  percentile,
  summarize,
} from "./region-picker-fixture.mjs"

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "region-picker-fixture-"))
after(() => fs.rmSync(scratch, { recursive: true, force: true }))

const template = fs.readFileSync(TEMPLATE, "utf8")
const page = buildFixturePage(template)

function embeddedCard(html) {
  const match = /<script id="fixture-card" type="application\/json">([^<]*)<\/script>/.exec(html)
  assert.ok(match, "the page embeds the card")
  return JSON.parse(match[1])
}

const LINE = (fields, at = "[2026-11-28][05:12:09]") =>
  `${at}[app_lib::capture::region_picker][INFO] region picker: session end platform=macos ` +
  `source=Shortcut reason=Completed code=none duration_ms=2400 ${fields}`

const METRICS =
  "freeze_ms=120 reveal_ms=240 follows=1 follow_max_ms=310 hovers=12 hover_element=8 " +
  "hover_window=3 hover_none=1 hover_dropped=2 hover_mean_ms=14 hover_max_ms=41 confirm_ms=35 " +
  "frozen_mib=19.8 overlay_frame_mib=3.1 host_mib_start=410.5 host_mib_peak=455.0"

describe("the fixture page", () => {
  it("carries exactly the card the development build checks against", () => {
    const card = embeddedCard(page)
    assert.equal(card.width, FIXTURE_CARD.width)
    assert.equal(card.height, FIXTURE_CARD.height)
    const data = new Uint8ClampedArray(Buffer.from(card.rgba, "base64"))
    assert.deepEqual(data, renderFixtureCard().data)
    assert.equal(
      checkFixtureCapture({ width: card.width, height: card.height, data })?.verdict,
      "pass"
    )
  })

  it("has one placeholder, and refuses a template without it", () => {
    assert.equal(template.split(PLACEHOLDER).length, 2)
    assert.ok(!page.includes(PLACEHOLDER))
    assert.throws(() => buildFixturePage("<html></html>"), /placeholder/)
  })

  it("has a script that parses and names only elements the page has", () => {
    const scripts = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1])
    assert.equal(scripts.length, 1)
    assert.doesNotThrow(() => new vm.Script(scripts[0]))
    const ids = new Set([...page.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]))
    const used = [...scripts[0].matchAll(/\$\("([^"]+)"\)/g)].map((match) => match[1])
    assert.ok(used.length > 20)
    for (const id of used) assert.ok(ids.has(id), `#${id} is not in the page`)
  })

  it("records the four A3 scenarios of the plan", () => {
    for (const scenario of ["click", "drag", "cross-display-release", "cancel-while-holding"]) {
      assert.ok(page.includes(`value="${scenario}"`), scenario)
    }
  })
})

describe("opening and the checklist", () => {
  it("opens in the default browser on macOS, Windows, and Linux", () => {
    assert.deepEqual(openCommand("darwin", "/tmp/a.html"), {
      command: "open",
      args: ["/tmp/a.html"],
    })
    assert.deepEqual(openCommand("win32", "C:\\a b\\a.html"), {
      command: "cmd",
      args: ["/c", "start", "", "C:\\a b\\a.html"],
    })
    assert.deepEqual(openCommand("linux", "/tmp/a.html"), {
      command: "xdg-open",
      args: ["/tmp/a.html"],
    })
    assert.equal(openCommand("freebsd", "/tmp/a.html"), null)
  })

  it("points at the app log directory of each platform", () => {
    assert.equal(
      defaultLogDir("darwin", {}, "/Users/me"),
      path.join("/Users/me", "Library", "Logs", "com.cognia.desktop")
    )
    assert.equal(
      defaultLogDir("win32", { LOCALAPPDATA: "/c/local" }, "/c/home"),
      path.join("/c/local", "com.cognia.desktop", "logs")
    )
    assert.equal(
      defaultLogDir("linux", {}, "/home/me"),
      path.join("/home/me", ".local", "share", "com.cognia.desktop", "logs")
    )
  })

  it("walks through A2, A3, A5, A8 and the P0 report", () => {
    const text = checklist("/tmp/page.html")
    for (const heading of ["A2", "A3", "A5", "A8", "P0", "/tmp/page.html", "--report"]) {
      assert.ok(text.includes(heading), heading)
    }
  })
})

describe("--report", () => {
  it("reads a session end line, keeping unreached figures as null", () => {
    assert.equal(parseSessionEnd("[2026-11-28][05:12:09][x][INFO] something else"), null)
    const session = parseSessionEnd(LINE(METRICS))
    assert.equal(session.at, "2026-11-28 05:12:09")
    assert.equal(session.source, "Shortcut")
    assert.equal(session.reveal_ms, 240)
    assert.equal(session.host_mib_peak, 455)
    const cancelled = parseSessionEnd(LINE("freeze_ms=90 reveal_ms=- confirm_ms=- hovers=0"))
    assert.equal(cancelled.reveal_ms, null)
    assert.equal(cancelled.freeze_ms, 90)
  })

  it("summarizes the P0 figures against the reveal budget", () => {
    const sessions = parseSessions(
      [
        LINE(METRICS),
        "[2026-11-28][05:13:00][other][INFO] unrelated",
        LINE(METRICS.replace("reveal_ms=240", "reveal_ms=420").replace("hovers=12", "hovers=4")),
        LINE(
          "freeze_ms=- reveal_ms=- follows=0 follow_max_ms=- hovers=0 host_mib_start=- host_mib_peak=-"
        ),
      ].join("\r\n")
    )
    assert.equal(sessions.length, 3)
    const total = summarize(sessions)
    assert.equal(total.overBudget, 1)
    assert.equal(total.revealMax, 420)
    assert.equal(total.revealP50, 240)
    assert.equal(total.hovers, 16)
    assert.equal(total.hoverMean, 14)
    assert.equal(total.hostGrowthMax, 44.5)
    const report = formatReport(sessions)
    assert.ok(report.includes("240ms✓"))
    assert.ok(report.includes("420ms✗"))
    assert.ok(report.includes(`超过 ${REVEAL_BUDGET_MS} ms 的 1 次`))
  })

  it("says so when there are no sessions", () => {
    assert.match(formatReport([]), /没有找到框选会话/)
    assert.equal(percentile([null, undefined], 50), null)
  })

  it("runs end to end on a log file, filtering by time and count", () => {
    const log = path.join(scratch, "cognia.log")
    fs.writeFileSync(
      log,
      [
        LINE(METRICS, "[2026-11-27][23:00:00]"),
        LINE(METRICS.replace("reveal_ms=240", "reveal_ms=180"), "[2026-11-28][01:00:00]"),
        LINE(METRICS.replace("reveal_ms=240", "reveal_ms=200"), "[2026-11-28][02:00:00]"),
      ].join("\n")
    )
    const script = path.join(ROOT, "scripts/smoke/region-picker-fixture.mjs")
    const run = (...args) =>
      spawnSync(process.execPath, [script, "--report", "--log", log, ...args], {
        cwd: ROOT,
        encoding: "utf8",
      })
    const since = run("--since", "2026-11-28 00:00:00")
    assert.equal(since.status, 0, since.stderr)
    assert.match(since.stdout, /会话 2 次/)
    const last = run("--last", "1")
    assert.match(last.stdout, /会话 1 次。显示冻结画面 p50 200ms/)
  })
})
