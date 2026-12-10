import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"

import {
  parseTrustRootValue,
  verifyBinaryContainsTrustRoot,
  verifyStaticExportContainsTrustRoot,
} from "./require-update-trust-root.mjs"

const PUB_A = "a".repeat(64)
const PUB_B = "b".repeat(64)

function sampleRoot(overrides = {}) {
  return {
    _type: "root",
    version: 1,
    expires: "2099-01-01T00:00:00Z",
    keys: {
      "root-key-1": { keytype: "ed25519", keyval: { public: PUB_A } },
      "targets-key-1": { keytype: "ed25519", keyval: { public: PUB_B } },
    },
    roles: {
      root: { keyids: ["root-key-1"], threshold: 1 },
      targets: { keyids: ["targets-key-1"], threshold: 1 },
    },
    ...overrides,
  }
}

test("parseTrustRootValue validates Ed25519 keys, thresholds, key references, and expiry (HU-09)", () => {
  const json = JSON.stringify(sampleRoot())
  const b64 = Buffer.from(json, "utf8").toString("base64")
  assert.deepEqual(parseTrustRootValue(b64).keyIds, ["root-key-1", "targets-key-1"])
  assert.equal(parseTrustRootValue(json).payload.version, 1)

  assert.throws(() => parseTrustRootValue(""), /missing or empty/i)
  assert.throws(
    () => parseTrustRootValue(JSON.stringify(sampleRoot({ expires: "2020-01-01T00:00:00Z" }))),
    /expired/i
  )
  assert.throws(
    () => parseTrustRootValue(JSON.stringify(sampleRoot({ _type: "targets" }))),
    /_type must be "root"/i
  )
  assert.throws(
    () =>
      parseTrustRootValue(
        JSON.stringify(
          sampleRoot({
            keys: { "root-key-1": { keytype: "ed25519", keyval: { public: "short" } } },
          })
        )
      ),
    /64-hex Ed25519/i
  )
})

test("verifyStaticExportContainsTrustRoot rejects coincidental keyId substrings and requires full root (HU-09)", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "cognia-trust-export-"))
  try {
    const chunks = path.join(dir, "_next", "static", "chunks")
    mkdirSync(chunks, { recursive: true })
    const b64 = Buffer.from(JSON.stringify(sampleRoot()), "utf8").toString("base64")
    // A coincidental keyId mention without the embedded trust root must fail.
    writeFileSync(path.join(chunks, "app.js"), 'const unrelated = "root-key-1";')
    assert.throws(() => verifyStaticExportContainsTrustRoot(dir, b64), /does not embed/i)

    writeFileSync(path.join(chunks, "app.js"), `const root = "${b64}";`)
    assert.ok(verifyStaticExportContainsTrustRoot(dir, b64).matchedFile.endsWith("app.js"))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("verifyBinaryContainsTrustRoot requires full root rather than short keyId (HU-09)", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "cognia-trust-bin-"))
  try {
    const bin = path.join(dir, "cognia-server")
    const b64 = Buffer.from(JSON.stringify(sampleRoot()), "utf8").toString("base64")
    writeFileSync(bin, Buffer.from("root-key-1", "utf8"))
    assert.throws(() => verifyBinaryContainsTrustRoot(bin, b64), /does not embed/i)

    writeFileSync(bin, Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(b64, "utf8")]))
    assert.equal(verifyBinaryContainsTrustRoot(bin, b64).matchedNeedle, b64)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
