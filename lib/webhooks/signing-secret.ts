/** Shared secure storage for the Standard Webhooks signing secret. */

import { createKeyringStore } from "@/lib/credentials/keyring-store"

const signingSecrets = createKeyringStore("webhooks")
const SIGNING_SECRET_KEY = "standard-signing-secret"

/** Loads the Standard Webhooks signing secret from keyring storage, or null if unset. */
export async function getWebhookSigningSecret(): Promise<string | null> {
  return signingSecrets.load(SIGNING_SECRET_KEY)
}

/** Persists a new signing secret, or removes it when given null or an empty string. */
export async function setWebhookSigningSecret(secret: string | null): Promise<void> {
  if (secret === null || secret.length === 0) {
    await signingSecrets.delete(SIGNING_SECRET_KEY)
    return
  }
  await signingSecrets.save(SIGNING_SECRET_KEY, secret)
}
