import assert from "node:assert/strict"
import { join } from "node:path"
import { before, describe, it } from "node:test"

import { END, loadMatrix, PAGES, renderTable, START, withTable, WORDING } from "./gen-agent-support-matrix.mjs"
import { readText, REPO_ROOT } from "./lib/generated-json.mjs"

describe("the support matrix page", () => {
  let rows
  before(async () => {
    rows = await loadMatrix()
  })

  for (const [locale, page] of Object.entries(PAGES)) {
    it(`${page} holds the table the current rules generate`, () => {
      const current = readText(join(REPO_ROOT, page))
      assert.equal(withTable(current, renderTable(rows, locale)), current)
    })
  }

  it("has the same number of cells in every line", () => {
    for (const locale of Object.keys(PAGES)) {
      const widths = renderTable(rows, locale)
        .split("\n")
        .map((line) => line.split(" | ").length)
      assert.deepEqual([...new Set(widths)], [WORDING[locale].columns.length])
    }
  })

  it("words the same places and reasons in both languages", () => {
    for (const part of ["place", "reason", "resume"]) {
      assert.deepEqual(Object.keys(WORDING.zh[part]).sort(), Object.keys(WORDING.en[part]).sort())
    }
  })

  const row = {
    presetId: "sample",
    place: "host",
    platforms: ["darwin", "linux"],
    picker: { state: "yes", reason: "offered" },
    cli: { state: "yes", reason: "offered" },
    subtask: { state: "no", reason: "service" },
    sandbox: { state: "yes", reason: "bundled", version: "1.2.3", tested: false, libc: ["glibc"] },
    history: { state: "unknown", reason: "negotiated" },
    testedVersions: [],
    supportedRange: ">=1.0.0 <2.0.0",
  }

  it("marks an unknown answer as unknown, never as a yes", () => {
    assert.equal(
      renderTable([row], "en").split("\n")[2],
      "| `sample` | Host (macOS, Linux) | ✓ | ✓ | — a service, not a command " +
        "| ✓ 1.2.3 (untested, not on Alpine) | ? known once connected | ? known once connected " +
        "| none; supports `>=1.0.0 <2.0.0` |"
    )
  })

  it("gives no platforms for a server, whose machine is unknown", () => {
    assert.match(
      renderTable([{ ...row, place: "remote" }], "en").split("\n")[2],
      /^\| `sample` \| your server \| /
    )
  })

  it("refuses a reason it has no words for", () => {
    assert.throws(
      () => renderTable([{ ...row, cli: { state: "no", reason: "brand-new" } }], "en"),
      /no wording for "brand-new"/
    )
  })

  it("replaces only what is between the markers", () => {
    assert.equal(
      withTable(`before\n${START}\nold\n${END}\nafter`, "| new |"),
      `before\n${START}\n\n| new |\n\n${END}\nafter`
    )
    assert.throws(() => withTable("no markers here", "| new |"), /has no/)
  })
})
