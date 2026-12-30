/**
 * The private key of a GitHub App and the short token it signs.
 *
 * GitHub hands the key out as PKCS#1 (`BEGIN RSA PRIVATE KEY`). WebCrypto only
 * reads PKCS#8, which is the same key with a header that names the algorithm.
 */

/** Not a private key that can sign for a GitHub App; GitHub was not asked. */
export class GithubAppKeyMalformed extends Error {
  constructor() {
    super("This is not an RSA private key in PEM format")
    this.name = "GithubAppKeyMalformed"
  }
}

const RSA_SHA256 = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }
/** Version 0, then `rsaEncryption` without parameters. */
const PKCS8_RSA_HEADER = [
  0x02, 0x01, 0x00, 0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01,
  0x05, 0x00,
]
const DER_SEQUENCE = 0x30
const DER_OCTET_STRING = 0x04

function der(tag: number, content: ArrayLike<number>): Uint8Array<ArrayBuffer> {
  const size: number[] = []
  for (let left = content.length; left > 0; left >>= 8) size.unshift(left & 0xff)
  const length = content.length < 0x80 ? [content.length] : [0x80 | size.length, ...size]
  const node = new Uint8Array(1 + length.length + content.length)
  node.set([tag, ...length])
  node.set(content, 1 + length.length)
  return node
}

function base64(bytes: Uint8Array): string {
  let binary = ""
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

const base64Url = (value: string | Uint8Array) =>
  base64(typeof value === "string" ? new TextEncoder().encode(value) : value)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "")

function pkcs8Of(pem: string): Uint8Array<ArrayBuffer> {
  // A key copied out of an environment file has its line breaks written out.
  const text = pem.replaceAll("\\n", "\n")
  const match =
    /-----BEGIN (RSA )?PRIVATE KEY-----([A-Za-z0-9+/=\s]+)-----END \1?PRIVATE KEY-----/.exec(
      text
    ) ??
    // Earlier versions took PKCS#8 without its first and last line, and some are stored so.
    /^()([A-Za-z0-9+/=\s]+)$/.exec(text)
  if (!match) throw new GithubAppKeyMalformed()
  let bytes: Uint8Array<ArrayBuffer>
  try {
    bytes = Uint8Array.from(atob(match[2].replace(/\s/gu, "")), (char) => char.charCodeAt(0))
  } catch {
    throw new GithubAppKeyMalformed()
  }
  if (!match[1]) return bytes
  const key = der(DER_OCTET_STRING, bytes)
  const body = new Uint8Array(PKCS8_RSA_HEADER.length + key.length)
  body.set(PKCS8_RSA_HEADER)
  body.set(key, PKCS8_RSA_HEADER.length)
  return der(DER_SEQUENCE, body)
}

async function signingKey(pem: string): Promise<CryptoKey> {
  const bytes = pkcs8Of(pem)
  try {
    return await crypto.subtle.importKey("pkcs8", bytes, RSA_SHA256, false, ["sign"])
  } catch {
    // The cause may describe the key.
    throw new GithubAppKeyMalformed()
  }
}

/** The key in the one form it is stored in, whichever way it was given. */
export async function normalizeGithubAppKey(pem: string): Promise<string> {
  await signingKey(pem)
  const lines = base64(pkcs8Of(pem)).match(/.{1,64}/gu)!
  return ["-----BEGIN PRIVATE KEY-----", ...lines, "-----END PRIVATE KEY-----"].join("\n")
}

/** Says for a few minutes that the sender is the App. `now` is GitHub's time as far as it is known. */
export async function createGithubAppJwt(appId: number, pem: string, now: number): Promise<string> {
  const seconds = Math.floor(now / 1000)
  const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }))
  const claims = base64Url(JSON.stringify({ iat: seconds - 60, exp: seconds + 9 * 60, iss: appId }))
  const signature = await crypto.subtle.sign(
    RSA_SHA256.name,
    await signingKey(pem),
    new TextEncoder().encode(`${header}.${claims}`)
  )
  return `${header}.${claims}.${base64Url(new Uint8Array(signature))}`
}
