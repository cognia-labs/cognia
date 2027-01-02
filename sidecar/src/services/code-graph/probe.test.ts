import test from "node:test"
import assert from "node:assert/strict"

import { probeCodeIndex } from "./probe.ts"

test("from source the index works, in a thread of its own", async () => {
  assert.equal(await probeCodeIndex(), null)
})
