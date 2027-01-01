// Endpoint + secret resolution for the share service. Mirrors the signaling
// pattern: a build-time default (`NEXT_PUBLIC_SHARE_URL`), overridable per
// install via `AppSettings.shareUrl`. The upload bearer secret lives in the OS
// keyring (never in settings / IndexedDB plaintext).
//
// A secret belongs to the service it was issued by: its keyring entry is named
// after that service's address, so pointing the app at another service can only
// find that service's own secret, or none.

import { getSettings } from "@/lib/db/settings"
import { getSecret, setSecret, clearSecret, type KeyringRef } from "@/lib/keyring"
import { DEFAULT_SHARE_URL, normalizeShareBaseUrl } from "./default-endpoint"

export interface ShareEndpoint {
  /** Base URL with no trailing slash. */
  baseUrl: string
  /** Bearer secret for write/delete; empty string when unconfigured. */
  uploadSecret: string
  organization?: {
    orgId: string
    request: (path: string, init: RequestInit) => Promise<Response>
  }
}

/** The service a `shareUrl` setting names; blank means the build's default. */
export function shareBaseUrlFor(shareUrl: string | undefined): string {
  return normalizeShareBaseUrl(shareUrl?.trim() || DEFAULT_SHARE_URL)
}

/**
 * Where `shareUrl`'s upload secret is kept. Addresses that name the same
 * service (host case, default port, trailing slash) share one entry.
 */
export function shareUploadSecretRef(shareUrl: string | undefined): KeyringRef {
  const base = shareBaseUrlFor(shareUrl)
  let canonical = base
  try {
    canonical = normalizeShareBaseUrl(new URL(base).href)
  } catch {
    // Not a URL: nothing can be sent there, but its entry must still be its own.
  }
  return { namespace: "share-links", key: `upload-secret:${canonical}` }
}

/** Resolve the live endpoint from settings + keyring. */
export async function resolveShareEndpoint(): Promise<ShareEndpoint> {
  const settings = await getSettings()
  const baseUrl = shareBaseUrlFor(settings?.shareUrl)
  const uploadSecret = (await getSecret(shareUploadSecretRef(settings?.shareUrl))) ?? ""
  return { baseUrl, uploadSecret }
}

/** Keep (or, when empty, forget) the upload secret of the service at `shareUrl`. */
export async function setShareUploadSecret(
  shareUrl: string | undefined,
  secret: string
): Promise<void> {
  const ref = shareUploadSecretRef(shareUrl)
  if (secret) await setSecret(ref, secret)
  else await clearSecret(ref, { strict: true })
}

/** Whether an upload secret is saved for the service at `shareUrl`. */
export async function hasShareUploadSecret(shareUrl: string | undefined): Promise<boolean> {
  return Boolean(await getSecret(shareUploadSecretRef(shareUrl)))
}
