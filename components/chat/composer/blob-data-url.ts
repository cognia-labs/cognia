/**
 * Shared `Blob` → `data:` URL conversion for composer attachments.
 * Callers choose whether to handle errors explicitly (throwing `readBlobAsDataUrl`)
 * or fall back to `null` (`blobUrlToDataUrlOrNull`).
 */

/** Where a staged attachment's bytes live. Anything else would be a request. */
const LOCAL_URL = /^(?:blob|data):/i

export function readBlobAsDataUrl(blob: Blob): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error ?? new Error("read failed"))
    reader.readAsDataURL(blob)
  })
}

export async function fetchBlobFromUrl(url: string | undefined): Promise<Blob> {
  if (!url || !LOCAL_URL.test(url)) throw new Error("not a local attachment URL")
  const res = await fetch(url)
  return res.blob()
}

export async function blobUrlToDataUrlOrNull(url: string): Promise<string | null> {
  try {
    const blob = await fetchBlobFromUrl(url)
    return await readBlobAsDataUrl(blob)
  } catch {
    return null
  }
}
