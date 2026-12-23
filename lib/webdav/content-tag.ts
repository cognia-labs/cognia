import type { WebDavClient } from "./client"

/**
 * The entity tag of `path` for a server that named none in the response that
 * carried `body`. PROPFIND answers for whatever is there by now, so the tag
 * counts only while the size is still that of `body`. A tag that cannot be tied
 * to the known content is no tag: the next upload then reports a conflict
 * instead of replacing a version nobody here has seen.
 */
export async function tagOfKnownContent(
  client: Pick<WebDavClient, "stat">,
  path: string,
  body: string
): Promise<string | undefined> {
  const entry = await client.stat(path)
  return entry?.size === new TextEncoder().encode(body).byteLength ? entry.etag : undefined
}
