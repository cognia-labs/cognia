import assert from "node:assert/strict"
import { test } from "node:test"
import { boundedRegexScan } from "./regex-scan.ts"

test("an over-budget scan is interrupted and the next batch can still run", () => {
  assert.throws(
    () =>
      boundedRegexScan(() => {
        const end = Date.now() + 1000
        while (Date.now() < end) {
          /* finite synchronous fixture */
        }
      }),
    { code: "ERR_SCRIPT_EXECUTION_TIMEOUT" }
  )
  let scanned = false
  boundedRegexScan(() => {
    scanned = true
  })
  assert.equal(scanned, true)
})
