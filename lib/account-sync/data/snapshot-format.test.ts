import { fromUtf8, randomBytes, sha256, toBase64Url } from "@cognia/sync-protocol"

import { revokeDevice } from "../enrollment/manage"
import type { SnapshotManifest } from "../sync-api"
import { __clearAccountSyncKeyCache } from "../vault-store"
import {
  SnapshotIntegrityError,
  chunkDescriptor,
  signSnapshotManifest,
  snapshotCipher,
  snapshotManifestSigningBytes,
  verifiedSnapshotCipher,
} from "./snapshot-format"
import { closeAll, syncedDevices, verifiedKeys, type SyncDevice } from "./test-support"

beforeEach(() => __clearAccountSyncKeyCache())

const unsigned = {
  snapshotId: "snp_00000000000000000000000001",
  spaceId: "space",
  upToSeq: 42,
  epoch: 3,
  schemaVer: 4,
  createdBy: "dev_A",
  createdAt: 1_790_000_000_000,
  chunks: [{ size: 7, sha256: "abc" }],
}

describe("snapshotManifestSigningBytes", () => {
  // The service checks these bytes (cognia-services `sync-server/src/snapshots.test.ts`
  // holds the same text), so a change here is a wire break.
  it("is the labelled canonical manifest", () => {
    expect(fromUtf8(snapshotManifestSigningBytes(unsigned))).toBe(
      'cognia-sync/op-sig\u0000{"chunks":[{"sha256":"abc","size":7}],"createdAt":1790000000000,' +
        '"createdBy":"dev_A","epoch":3,"kind":"snapshot-manifest","schemaVer":4,' +
        '"snapshotId":"snp_00000000000000000000000001","spaceId":"space","upToSeq":42}'
    )
  })
})

describe("snapshotCipher", () => {
  const key = randomBytes(32)
  const hlc = `${"0".repeat(12)}-0000-dev_A`
  const payload = JSON.stringify({ t: "sessions", id: "s1", k: "delete", at: hlc })

  it("opens a chunk only in the place it was sealed for", async () => {
    const cipher = await snapshotCipher(key, unsigned)
    const sealed = await cipher.seal(1, [payload])
    const descriptor = await chunkDescriptor(sealed)
    expect(descriptor).toEqual({
      size: sealed.length,
      sha256: toBase64Url(await sha256(sealed)),
    })
    await expect(cipher.open(0, descriptor, sealed)).rejects.toThrow("chunk 0 does not open")
    const other = await snapshotCipher(key, { ...unsigned, snapshotId: "snp_other" })
    await expect(other.open(1, descriptor, sealed)).rejects.toThrow(SnapshotIntegrityError)
    const altered = sealed.slice()
    altered[altered.length - 1]! ^= 1
    await expect(cipher.open(1, descriptor, altered)).rejects.toThrow("not the one that was signed")
    await expect(cipher.open(1, await chunkDescriptor(altered), altered)).rejects.toThrow(
      "chunk 1 does not open"
    )
  })

  it("refuses contents that are not op payloads", async () => {
    const cipher = await snapshotCipher(key, unsigned)
    for (const text of ['{"t":"sessions"}', "7", '"x"']) {
      const sealed = await cipher.seal(0, [text])
      await expect(cipher.open(0, await chunkDescriptor(sealed), sealed)).rejects.toThrow(
        SnapshotIntegrityError
      )
    }
  })
})

describe("verifiedSnapshotCipher", () => {
  it("trusts a manifest only from a device that held its key", async () => {
    const { devices } = await syncedDevices(["a", "b"])
    const [a, b] = devices as [SyncDevice, SyncDevice]
    const { keys, registry, chain } = await verifiedKeys(b)
    const signedBy = (over: Partial<SnapshotManifest> = {}) =>
      signSnapshotManifest(keys, {
        ...unsigned,
        spaceId: registry.state.spaceId,
        epoch: registry.state.epoch,
        createdBy: keys.deviceId,
        ...over,
      })
    const good = await signedBy()
    await expect(verifiedSnapshotCipher(good, registry, chain)).resolves.toBeDefined()

    const refusals: [string, SnapshotManifest][] = [
      ["another space's", await signedBy({ spaceId: "other" })],
      ["not in this space", await signedBy({ createdBy: "dev_stranger" })],
      ["does not verify", { ...good, upToSeq: 43 }],
      ["does not verify", { ...good, sig: "?" }],
      ["does not verify", await signedBy({ createdBy: (await a.keys()).deviceId })],
      ["no key for epoch 9", await signedBy({ epoch: 9 })],
    ]
    for (const [reason, manifest] of refusals)
      await expect(verifiedSnapshotCipher(manifest, registry, chain)).rejects.toThrow(reason)

    // Removed: what it signed under earlier keys still counts, nothing after.
    await revokeDevice(a.context, await a.keys(), keys.deviceId)
    const after = await verifiedKeys(a)
    await expect(verifiedSnapshotCipher(good, after.registry, after.chain)).resolves.toBeDefined()
    await expect(
      verifiedSnapshotCipher(
        await signedBy({ epoch: after.registry.state.epoch }),
        after.registry,
        after.chain
      )
    ).rejects.toThrow("never held")
    closeAll(devices)
  })
})
