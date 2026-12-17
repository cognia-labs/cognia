/** CLI transport for the shared skills.sh client. No renderer settings, native
 * HTTP bridge or local database are needed to browse or review a snapshot. */
import { readBytesBounded } from "@cognia/web-search/bounded-response"
import {
  MAX_RESOURCE_BYTES_DISK,
  MAX_RESOURCE_BYTES_WEB,
  MAX_RESOURCES_PER_SKILL,
  validateDirName,
  validateResourcePath,
} from "@/lib/skills/bundle/limits"
import {
  createSkillsShClient,
  parseSkillsShTriple,
  SKILLS_SH_BASE_URL,
  toMarketplaceItem,
  type SkillsShFile,
  type SkillsShRisk,
} from "@/lib/skills/marketplace-client"
import type { MarketplaceItem } from "@/lib/skills/marketplace-types"
import { bundledRegistryItems } from "@/lib/skills/registry-catalog"
import { computeSkillsShFilesHash, filesToBundleResult } from "@/lib/skills/skillssh-install"

export class SkillMarketError extends Error {
  constructor(
    readonly code: "badRef" | "invalid" | "network" | "limited" | "changed" | "unsafe" | "write",
    readonly status?: number
  ) {
    super(code)
    this.name = "SkillMarketError"
  }
}

const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i

export function resolveSkillSource(input: string): MarketplaceItem {
  const triple = input
    .trim()
    .replace(/^https:\/\/skills\.sh\//, "")
    .replace(/\/$/, "")
  const ref = parseSkillsShTriple(triple)
  if (!ref || validateDirName(ref.slug) || WINDOWS_RESERVED.test(ref.slug))
    throw new SkillMarketError("badRef")
  return toMarketplaceItem({ triple, name: ref.slug, source: `${ref.owner}/${ref.repo}` })
}

async function fetchText(url: string, signal?: AbortSignal, token?: string) {
  const headers: Record<string, string> = {
    Accept:
      token || !url.startsWith("https://raw.githubusercontent.com/")
        ? "application/json"
        : "text/plain",
  }
  if (token) {
    if (!url.startsWith(`${SKILLS_SH_BASE_URL}/api/v1/`)) throw new SkillMarketError("badRef")
    headers.Authorization = `Bearer ${token}`
  }
  const timeout = AbortSignal.timeout(15_000)
  const response = await fetch(url, {
    headers,
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new SkillMarketError(response.status === 429 ? "limited" : "network", response.status)
  }
  const bytes = await readBytesBounded(response, MAX_RESOURCE_BYTES_WEB)
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes)
}

function client(signal?: AbortSignal) {
  return createSkillsShClient(
    async (url, opts) => JSON.parse(await fetchText(url, signal, opts?.bearerToken)),
    () => process.env.COGNIA_SKILLS_SH_TOKEN?.trim() || null
  )
}

export async function searchSkills(
  search: string,
  signal?: AbortSignal
): Promise<MarketplaceItem[]> {
  const items = await client(signal).fetchSkillsShItems({ search })
  return items.filter((item) => {
    if (typeof item.name !== "string" || !item.name.trim() || typeof item.sourceId !== "string")
      return false
    const parsed = parseSkillsShTriple(item.sourceId)
    return Boolean(
      parsed &&
      item.repository === `${parsed.owner}/${parsed.repo}` &&
      !validateDirName(parsed.slug) &&
      !WINDOWS_RESERVED.test(parsed.slug)
    )
  })
}

export interface SkillReview {
  slug: string
  item: MarketplaceItem
  files: SkillsShFile[]
  hash: string
  risk: SkillsShRisk | "missing" | "unavailable"
  warnings: string[]
}

export function validateSkillSnapshot(files: unknown, name: string) {
  const invalid = () => new SkillMarketError("invalid")
  if (!Array.isArray(files) || !files.length || files.length > MAX_RESOURCES_PER_SKILL + 1)
    throw invalid()
  const seen = new Set<string>()
  const directories = new Set<string>()
  const validated: SkillsShFile[] = []
  let bytes = 0
  for (const entry of files) {
    if (
      !entry ||
      typeof entry.path !== "string" ||
      typeof entry.contents !== "string" ||
      (entry.type !== undefined && entry.type !== "file") ||
      entry.symlink ||
      entry.link
    )
      throw invalid()
    const { path, contents } = entry as SkillsShFile
    const parts = path.split("/")
    const key = path.normalize("NFC").toLowerCase()
    const size = Buffer.byteLength(contents)
    bytes += size
    if (
      validateResourcePath(path) ||
      /[\\:*?"<>|]/.test(path) ||
      /\p{Cc}/u.test(path) ||
      parts.length > 9 ||
      parts.some((part) => WINDOWS_RESERVED.test(part) || /[ .]$/.test(part)) ||
      seen.has(key) ||
      directories.has(key) ||
      (key.split("/").at(-1) === "skill.md" && path !== "SKILL.md") ||
      size > MAX_RESOURCE_BYTES_DISK ||
      bytes > MAX_RESOURCE_BYTES_WEB ||
      contents.includes("\u0000") ||
      contents.includes("\u0001") ||
      Buffer.from(contents).toString("utf8") !== contents
    )
      throw invalid()
    for (let i = 1; i < parts.length; i++) {
      const dir = key.split("/").slice(0, i).join("/")
      if (seen.has(dir)) throw invalid()
      directories.add(dir)
    }
    seen.add(key)
    validated.push({ path, contents })
  }
  if (!seen.has("skill.md")) throw invalid()
  try {
    const bundle = filesToBundleResult(validated, name)
    return {
      files: validated,
      warnings: [...bundle.warnings, ...bundle.nonFatalValidationErrors.map((e) => e.message)],
    }
  } catch {
    throw invalid()
  }
}

export async function reviewSkill(
  item: MarketplaceItem,
  signal?: AbortSignal
): Promise<SkillReview> {
  let files: SkillsShFile[]
  let risk: SkillReview["risk"] = "missing"
  let slug: string
  if (item.source === "registry") {
    const known = bundledRegistryItems().find((row) => row.id === item.id)
    const url = known?.rawSkillUrl
    if (
      !known ||
      !url ||
      url !== item.rawSkillUrl ||
      !url.startsWith("https://raw.githubusercontent.com/") ||
      validateDirName(known.sourceId)
    )
      throw new SkillMarketError("badRef")
    item = known
    slug = known.sourceId
    files = [{ path: "SKILL.md", contents: await fetchText(url, signal) }]
  } else {
    item = resolveSkillSource(item.sourceId)
    slug = item.name
    const api = client(signal)
    const [detail, audit] = await Promise.all([
      api.fetchSkillsShDetail(item),
      api.fetchSkillsShAudit(item).then(
        (a) => a?.worstRisk ?? ("missing" as const),
        () => "unavailable" as const
      ),
    ])
    files = detail.files
    risk = audit
  }
  signal?.throwIfAborted()
  const snapshot = validateSkillSnapshot(files, item.name)
  return { slug, item, risk, ...snapshot, hash: await computeSkillsShFilesHash(snapshot.files) }
}
