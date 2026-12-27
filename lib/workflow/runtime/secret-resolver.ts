import type { SecretResolver } from "@cognia/plugin-contract/lib/workflow/runtime/secret-resolver"
export type { SecretResolver } from "@cognia/plugin-contract/lib/workflow/runtime/secret-resolver"

/** Has no key for any ref. For runs that must not read one. */
export const NoopSecretResolver: SecretResolver = {
  resolve: async () => undefined,
}
