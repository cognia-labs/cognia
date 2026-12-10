/**
 * Read the build identity an exported page carries.
 *
 * The root layout writes `<meta name="cognia-build" content="{…}">` into every
 * page (`metadata.other`, lib/app-version.ts `BUILD_IDENTITY`). Tools that
 * take an export as input read it back here: the Tauri packaging check refuses
 * anything but the shared web export, and the CI bundle report refuses to
 * compare two different builds.
 */

const META_TAG = /<meta\b[^>]*>/gi

function attribute(tag, name) {
  const match = new RegExp(`\\s${name}="([^"]*)"`, "i").exec(tag)
  return match ? match[1] : null
}

function decodeAttribute(value) {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
}

/**
 * @param {string} html an exported page
 * @returns {{ version?: string, commit?: string | null, builtAt?: string | null,
 *   variant?: string, e2e?: boolean, sameOriginHost?: boolean } | null}
 */
export function readBuildIdentity(html) {
  for (const tag of html.match(META_TAG) ?? []) {
    if (attribute(tag, "name") !== "cognia-build") continue
    const content = attribute(tag, "content")
    if (content === null) return null
    try {
      const identity = JSON.parse(decodeAttribute(content))
      return identity && typeof identity === "object" && !Array.isArray(identity) ? identity : null
    } catch {
      return null
    }
  }
  return null
}
