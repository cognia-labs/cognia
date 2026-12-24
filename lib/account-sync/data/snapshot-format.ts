/**
 * What a snapshot looks like on the wire (protocol §8): sealed chunks of op
 * payloads, and the manifest that names them, signed by the device that made
 * them.
 *
 * A chunk holds the same payloads the op log carries (§7.2), so a snapshot is
 * read, checked and merged by the code that reads ops, and a field, a table or
 * a settings key needs no second format. It is JSON, gzipped (chats shrink
 * several times), padded, and sealed under the epoch's `op` subkey. Its place
 * in its snapshot is authenticated with it, so chunks cannot be swapped.
 */

import { gunzipSync, gzipSync } from "fflate"

import {
  aesGcmDecrypt,
  aesGcmEncrypt,
  canonicalJsonBytes,
  concatBytes,
  ecdsaSign,
  ecdsaVerifyWithKey,
  fromBase64Url,
  fromUtf8,
  importEcdsaPublicKey,
  labelled,
  opKey,
  pad,
  parseOpPayload,
  randomBytes,
  sha256,
  toBase64Url,
  unpad,
  utf8,
  type FoldedRegistry,
  type OpPayload,
} from "@cognia/sync-protocol"

import type { DeviceKeys, EpochKeyChain } from "@/lib/account-sync/crypto"
import type { SnapshotChunkDescriptor, SnapshotManifest } from "@/lib/account-sync/sync-api"

import { removalEpochs } from "./op-origin"

const NONCE_BYTES = 12

/** A snapshot this device cannot use: not signed by a device it trusts, or damaged. */
export class SnapshotIntegrityError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "SnapshotIntegrityError"
  }
}

/** Seals and opens the chunks of one snapshot. */
export interface SnapshotCipher {
  /** `payloads` as JSON texts, which is how the producer measures them. */
  seal(index: number, payloads: readonly string[]): Promise<Uint8Array>
  /** Throws `SnapshotIntegrityError` unless `sealed` is the chunk `descriptor` promises. */
  open(index: number, descriptor: SnapshotChunkDescriptor, sealed: Uint8Array): Promise<OpPayload[]>
}

export async function snapshotCipher(
  epochKey: Uint8Array,
  snapshot: Pick<SnapshotManifest, "spaceId" | "snapshotId" | "epoch">
): Promise<SnapshotCipher> {
  const { spaceId, snapshotId, epoch } = snapshot
  const key = await opKey(epochKey, spaceId)
  const aad = (index: number) =>
    labelled(
      "op",
      canonicalJsonBytes({ kind: "snapshot-chunk", spaceId, snapshotId, epoch, index })
    )
  return {
    async seal(index, payloads) {
      const nonce = randomBytes(NONCE_BYTES)
      const plaintext = pad(gzipSync(utf8(`[${payloads.join(",")}]`)))
      return concatBytes(nonce, await aesGcmEncrypt(key, nonce, plaintext, aad(index)))
    },
    async open(index, descriptor, sealed) {
      if ((await chunkDescriptor(sealed)).sha256 !== descriptor.sha256)
        throw new SnapshotIntegrityError(`snapshot chunk ${index} is not the one that was signed`)
      try {
        const plaintext = await aesGcmDecrypt(
          key,
          sealed.slice(0, NONCE_BYTES),
          sealed.slice(NONCE_BYTES),
          aad(index)
        )
        const payloads: unknown = JSON.parse(fromUtf8(gunzipSync(unpad(plaintext))))
        return (payloads as unknown[]).map(parseOpPayload)
      } catch {
        throw new SnapshotIntegrityError(`snapshot chunk ${index} does not open`)
      }
    },
  }
}

export async function chunkDescriptor(sealed: Uint8Array): Promise<SnapshotChunkDescriptor> {
  return { size: sealed.length, sha256: toBase64Url(await sha256(sealed)) }
}

export function snapshotManifestSigningBytes(manifest: Omit<SnapshotManifest, "sig">): Uint8Array {
  return labelled("op-sig", canonicalJsonBytes({ kind: "snapshot-manifest", ...manifest }))
}

export async function signSnapshotManifest(
  device: Pick<DeviceKeys, "sign">,
  unsigned: Omit<SnapshotManifest, "sig">
): Promise<SnapshotManifest> {
  const signature = await ecdsaSign(device.sign.privateKey, snapshotManifestSigningBytes(unsigned))
  return { ...unsigned, sig: toBase64Url(signature) }
}

/**
 * Checks a manifest against the verified device list, as an op's origin is
 * (`op-origin.ts`), and returns the cipher for its chunks.
 */
export async function verifiedSnapshotCipher(
  manifest: SnapshotManifest,
  registry: FoldedRegistry,
  chain: EpochKeyChain
): Promise<SnapshotCipher> {
  if (manifest.spaceId !== registry.state.spaceId)
    throw new SnapshotIntegrityError("the snapshot is another space's")
  const creator = registry.state.devices[manifest.createdBy]
  if (!creator) throw new SnapshotIntegrityError("the snapshot's device is not in this space")
  const removedAt = removalEpochs(registry).get(manifest.createdBy)
  if (removedAt !== undefined && manifest.epoch >= removedAt)
    throw new SnapshotIntegrityError("the snapshot is sealed under a key its device never held")
  let signed = false
  try {
    const { sig, ...unsigned } = manifest
    signed = await ecdsaVerifyWithKey(
      await importEcdsaPublicKey(fromBase64Url(creator.signPub)),
      fromBase64Url(sig),
      snapshotManifestSigningBytes(unsigned)
    )
  } catch {
    // Not a manifest at all: as bad as a wrong signature.
  }
  if (!signed) throw new SnapshotIntegrityError("the snapshot's signature does not verify")
  const epochKey = chain.get(manifest.epoch)
  if (!epochKey)
    throw new SnapshotIntegrityError(`this device holds no key for epoch ${manifest.epoch}`)
  return snapshotCipher(epochKey, manifest)
}
