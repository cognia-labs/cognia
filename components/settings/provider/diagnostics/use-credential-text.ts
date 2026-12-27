import { useTranslations } from "next-intl"

import { credentialLabel } from "@/lib/provider-diagnostics/format"

/** How the sections name the key or account behind a stored credential fingerprint. */
export function useCredentialText(): (fingerprint: string) => string {
  const t = useTranslations("providers.diagnostics.credential")
  return (fingerprint) => {
    const { kind, name } = credentialLabel(fingerprint)
    return kind === "other" ? name : t(kind, { name })
  }
}
