/** Worker entry of `deriveArgon2id`. The derived bytes are handed over, not copied. */
import { argon2id } from "@noble/hashes/argon2.js"

import type { Argon2WorkerRequest } from "./argon2id"

self.onmessage = ({ data }: MessageEvent<Argon2WorkerRequest>) => {
  try {
    const derived = argon2id(data.secret, data.salt, data.options)
    self.postMessage(derived, { transfer: [derived.buffer] })
  } finally {
    data.secret.fill(0)
  }
}
