/**
 * Which server a credential belongs to.
 *
 * A key, a token and a header are entered for one address and go nowhere else.
 * An address is the same one when scheme, host and port are; its path is not
 * asked, because a provider serves several APIs from one server.
 */

import { getAllProviders, type UserProviderSettings } from "@cognia/provider-types"
import { allowsAmbientSdkCredential } from "@cognia/provider-types/keyless-credentials"
import { ADDRESS_BOUND_FIELDS } from "@cognia/provider-types/provider-secrets"

function originOf(address: string | undefined): string | null {
  try {
    const url = new URL(address?.trim() ?? "")
    // Credentials in an address make it somebody's own, whatever its host is.
    if (url.username || url.password) return null
    return url.protocol === "https:" || url.protocol === "http:" ? url.origin : null
  } catch {
    return null
  }
}

/** Whether two addresses belong to the same server, so one credential serves both. */
export function sameEndpointOrigin(left: string | undefined, right: string | undefined): boolean {
  const origin = originOf(left)
  return origin !== null && origin === originOf(right)
}

/**
 * Whether a built-in provider's row is served by its vendor: it names no
 * address, or one on the vendor's own server. Only then may a credential issued
 * by the vendor go there, or the row's own be sent to the vendor.
 */
export function isVendorEndpoint(providerId: string, baseURL: string | undefined): boolean {
  const address = baseURL?.trim()
  if (!address) return true
  const shipped = getAllProviders()[providerId]?.defaultBaseURL
  if (shipped) return sameEndpointOrigin(address, shipped)
  return (
    originOf(address)?.startsWith("https:") === true &&
    allowsAmbientSdkCredential({ sdk: providerId, baseURL: address })
  )
}

/**
 * Whether a credential entered for one address of a provider belongs to
 * another. Blank is the vendor's own.
 */
export function sameProviderServer(
  providerId: string,
  left: string | undefined,
  right: string | undefined
): boolean {
  if ((left?.trim() ?? "") === (right?.trim() ?? "")) return true
  return isVendorEndpoint(providerId, left)
    ? isVendorEndpoint(providerId, right)
    : sameEndpointOrigin(left, right)
}

/**
 * The patch that points a built-in provider's row at `baseURL` (blank for the
 * vendor's own). On another server than before, everything entered for the old
 * one is taken off the row in the same write; spread what the new address
 * brings after it.
 */
export function rowAtAddress(
  providerId: string,
  row: Partial<UserProviderSettings> | undefined,
  baseURL: string
): Partial<UserProviderSettings> {
  return {
    ...(sameProviderServer(providerId, row?.baseURL, baseURL)
      ? {}
      : Object.fromEntries(ADDRESS_BOUND_FIELDS.map((field) => [field, undefined]))),
    baseURL: baseURL.trim(),
  }
}
