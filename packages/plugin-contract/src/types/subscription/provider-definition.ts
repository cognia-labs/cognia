import { isValidSubscriptionProviderId } from "./credential"
import type { ProviderModelDiscoveryEntry } from "@cognia/provider-types/provider"
import type { PluginResolvedIcon } from "../plugin/plugin"
import type { SourceDescriptor } from "./descriptor"

export type SubscriptionBillingMode = "subscription" | "pay-as-you-go"

/** Plugin-shipped pure response parser module (compiled JS, receives no credentials or headers). */
export interface SubscriptionUsageParserSpec {
  /** Plugin-relative compiled JS entry path (e.g. `"dist/usage-parser.js"`). */
  entry: string
  /** Named export function inside `entry` (defaults to `"parseUsage"` or `default`). */
  export?: string
}

/** Credential-free, header-stripped response input passed to a plugin's pure usage parser. */
export interface SubscriptionUsageParserInput {
  status: number
  body: string
  now: number
  locale: string
  providerId: string
}

/** Normalized meter emitted by a plugin's pure usage parser; host validates and classifies status. */
export interface SubscriptionUsageParsedMeter {
  id: string
  kind?: "window" | "balance"
  labelKey?: string
  label?: string
  usedPct?: number | null
  resetAt?: number | null
  used?: number
  total?: number
  remaining?: number
  unit?: string
  currency?: string
}

export interface SubscriptionUsageParserOutput {
  meters: SubscriptionUsageParsedMeter[]
  notice?: string
  error?: string
}

export type SubscriptionUsageResponseParser = (
  input: SubscriptionUsageParserInput
) => SubscriptionUsageParserOutput | null

/** Host-executed declarative GET usage request. Credentials stay strictly host-owned. */
export interface SubscriptionDescriptorUsageDefinition {
  baseUrl?: string
  request: SourceDescriptor["request"]
  /** Declarative dot-path extractor (also acts as fallback in headless/non-JS environments). */
  extract?: SourceDescriptor["extract"]
  /** Optional pure response parser for complex multi-window / count / boost responses. */
  parser?: SubscriptionUsageParserSpec
}

export interface SubscriptionCredentialFieldOption {
  value: string
  label?: string
  labelKey?: string
}

/**
 * Declarative extra credential input rendered by the host account dialog.
 * Strictly usage-scoped so inference authentication stays single-path and host-owned.
 */
export interface SubscriptionCredentialFieldSpec {
  id: string
  kind: "secret" | "text" | "select"
  scope: "usage"
  required?: boolean
  label?: string
  labelKey?: string
  placeholder?: string
  placeholderKey?: string
  help?: string
  helpKey?: string
  options?: SubscriptionCredentialFieldOption[]
  pattern?: string
}

/** Declarative usage-credential form metadata owned by a subscription plugin. */
export interface SubscriptionCredentialsSchema {
  title?: string
  titleKey?: string
  hint?: string
  hintKey?: string
  missingHint?: string
  missingHintKey?: string
  extra?: SubscriptionCredentialFieldSpec[]
}

export type VolcengineUsageProduct =
  "agent-plan" | "coding-plan" | "agent-plan-team" | "coding-plan-team"

/** Host-executed Volcengine SigV4 OpenAPI usage adapter (control-plane AK/SK live in the host vault). */
export interface SubscriptionVolcengineUsageDefinition {
  adapter: "volcengine-ark"
  product: VolcengineUsageProduct
}

/** Host-executed usage definition. Plugins declare only pure JSON; credentials stay host-owned. */
export type SubscriptionUsageDefinition =
  SubscriptionDescriptorUsageDefinition | SubscriptionVolcengineUsageDefinition

export function isVolcengineUsageDefinition(
  usage: SubscriptionUsageDefinition | undefined
): usage is SubscriptionVolcengineUsageDefinition {
  return Boolean(usage && "adapter" in usage && usage.adapter === "volcengine-ark")
}

export function isDescriptorUsageDefinition(
  usage: SubscriptionUsageDefinition | undefined
): usage is SubscriptionDescriptorUsageDefinition {
  return Boolean(usage && "request" in usage && ("extract" in usage || "parser" in usage))
}

/** Strict domain-suffix check for mainland Volcengine Ark hosts. */
export function isVolcengineHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.+$/, "")
  return host === "volces.com" || host.endsWith(".volces.com")
}

/** Strict domain-suffix check for international BytePlus ModelArk hosts. */
export function isBytePlusHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.+$/, "")
  return (
    host === "bytepluses.com" ||
    host.endsWith(".bytepluses.com") ||
    host === "byteplusapi.com" ||
    host.endsWith(".byteplusapi.com")
  )
}

/** Control-plane OpenAPI origin used by the Volcengine usage adapter for a given inference base URL. */
export function volcengineUsageDestination(baseUrl?: string): string {
  if (baseUrl) {
    try {
      const host = new URL(baseUrl).hostname
      if (isBytePlusHost(host)) {
        return "https://open.byteplusapi.com"
      }
    } catch {
      /* Fall back to the mainland control-plane host. */
    }
  }
  return "https://open.volcengineapi.com"
}

/** Optional fields retain "unknown" until the provider supplies real metadata. */
export type SubscriptionModelDefinition = Omit<
  ProviderModelDiscoveryEntry,
  "provider" | "knownFields"
>

/** Standard endpoints, relative to the provider's protocol base. No arbitrary fetch callbacks. */
export interface SubscriptionModelApi {
  list: boolean
  retrieve?: boolean
}

/** Host-owned account setup metadata. It never contains credentials or executable callbacks. */
export interface SubscriptionProviderDefinition {
  id: string
  name: string
  nameKey?: string
  billingMode?: SubscriptionBillingMode
  brandId?: string
  icon?: string
  iconDark?: string
  brandColor?: string
  resolvedIcon?: PluginResolvedIcon
  resolvedIconDark?: PluginResolvedIcon
  /** Optional grouped family id (`${pluginId}:${familyId}`) when registered via `variants`. */
  groupId?: string
  groupName?: string
  groupNameKey?: string
  groupDescription?: string
  groupDescriptionKey?: string
  region?: string
  /** Separate pay-as-you-go provider identities offered alongside this subscription. */
  relatedProviderIds?: string[]
  usage?: SubscriptionUsageDefinition
  credentials?: SubscriptionCredentialsSchema
  authMode: "anthropic-oauth" | "codex-oauth" | "api-key"
  baseUrl?: string
  protocol?: "openai" | "anthropic"
  apiFlavor?: "chat" | "responses"
  models?: string[]
  modelMetadata?: SubscriptionModelDefinition[]
  modelApi?: SubscriptionModelApi
  apiKeyUrl?: string
  usageUrl?: string
  docsUrl?: string
  description?: string
  descriptionKey?: string
  source: "builtin" | "custom" | "plugin" | "unavailable"
  pluginId?: string
  available?: boolean
  legacyCredentialKind?: "opencode" | "commandcode"
  plans?: Array<{ id: string; name: string; baseUrl: string; chatProviderId: string }>
}

/** One concrete region/protocol endpoint inside a multi-variant subscription family. */
export interface PluginSubscriptionProviderVariant {
  id: string
  name: string
  nameKey?: string
  region?: string
  protocol: "openai" | "anthropic"
  apiFlavor?: "chat" | "responses"
  baseUrl: string
  icon?: string
  iconDark?: string
  brandColor?: string
  brandId?: string
  models?: Array<string | SubscriptionModelDefinition>
  modelApi?: SubscriptionModelApi
  apiKeyUrl?: string
  usageUrl?: string
  docsUrl?: string
  description?: string
  descriptionKey?: string
  relatedProviderIds?: string[]
  usage?: SubscriptionUsageDefinition
  credentials?: SubscriptionCredentialsSchema
}

/** Single-endpoint JSON manifest contribution; ids are namespaced by the host on activation. */
export interface PluginSubscriptionProviderSingleDefinition {
  id: string
  name: string
  nameKey?: string
  billingMode?: SubscriptionBillingMode
  brandId?: string
  icon?: string
  iconDark?: string
  brandColor?: string
  /** Separate pay-as-you-go provider identities; never subscription relay aliases. */
  relatedProviderIds?: string[]
  usage?: SubscriptionUsageDefinition
  credentials?: SubscriptionCredentialsSchema
  baseUrl: string
  protocol: "openai" | "anthropic"
  apiFlavor?: "chat" | "responses"
  models: Array<string | SubscriptionModelDefinition>
  modelApi?: SubscriptionModelApi
  apiKeyUrl?: string
  usageUrl?: string
  docsUrl?: string
  description?: string
  descriptionKey?: string
  variants?: undefined
}

/**
 * Multi-variant family contribution sharing brand metadata, models, and defaults
 * across regional / protocol endpoints while keeping each variant's underlying
 * vault & chat provider identity (`${pluginId}:${variant.id}`).
 */
export interface PluginSubscriptionProviderFamilyDefinition {
  id: string
  name: string
  nameKey?: string
  billingMode?: SubscriptionBillingMode
  brandId?: string
  icon?: string
  iconDark?: string
  brandColor?: string
  relatedProviderIds?: string[]
  usage?: SubscriptionUsageDefinition
  credentials?: SubscriptionCredentialsSchema
  models?: Array<string | SubscriptionModelDefinition>
  modelApi?: SubscriptionModelApi
  apiKeyUrl?: string
  usageUrl?: string
  docsUrl?: string
  description?: string
  descriptionKey?: string
  variants: PluginSubscriptionProviderVariant[]
}

/** JSON manifest contribution; ids are namespaced by the host on plugin activation. */
export type PluginSubscriptionProviderDefinition =
  PluginSubscriptionProviderSingleDefinition | PluginSubscriptionProviderFamilyDefinition

export interface ExpandedPluginSubscriptionProvider extends PluginSubscriptionProviderSingleDefinition {
  /** Unnamespaced family id when expanded from `variants`. */
  groupLocalId?: string
  groupName?: string
  groupNameKey?: string
  groupDescription?: string
  groupDescriptionKey?: string
  region?: string
}

export function isSubscriptionProviderFamily(
  definition: PluginSubscriptionProviderDefinition
): definition is PluginSubscriptionProviderFamilyDefinition {
  return Array.isArray((definition as PluginSubscriptionProviderFamilyDefinition).variants)
}

/**
 * Expand a single or multi-variant manifest contribution into concrete provider
 * definitions with inherited defaults. Preserves each variant's exact `id` so
 * existing vault accounts and chat provider references need no migration.
 */
export function expandPluginSubscriptionProviders(
  definition: PluginSubscriptionProviderDefinition
): ExpandedPluginSubscriptionProvider[] {
  if (!isSubscriptionProviderFamily(definition)) {
    return [structuredClone(definition)]
  }
  return definition.variants.map((variant): ExpandedPluginSubscriptionProvider => {
    const models = variant.models ?? definition.models ?? []
    return structuredClone({
      id: variant.id,
      name: variant.name,
      ...(variant.nameKey !== undefined ? { nameKey: variant.nameKey } : {}),
      ...(definition.billingMode !== undefined ? { billingMode: definition.billingMode } : {}),
      ...(variant.brandId !== undefined
        ? { brandId: variant.brandId }
        : definition.brandId !== undefined
          ? { brandId: definition.brandId }
          : {}),
      ...(variant.icon !== undefined
        ? { icon: variant.icon }
        : definition.icon !== undefined
          ? { icon: definition.icon }
          : {}),
      ...(variant.iconDark !== undefined
        ? { iconDark: variant.iconDark }
        : definition.iconDark !== undefined
          ? { iconDark: definition.iconDark }
          : {}),
      ...(variant.brandColor !== undefined
        ? { brandColor: variant.brandColor }
        : definition.brandColor !== undefined
          ? { brandColor: definition.brandColor }
          : {}),
      ...(variant.relatedProviderIds !== undefined
        ? { relatedProviderIds: variant.relatedProviderIds }
        : definition.relatedProviderIds !== undefined
          ? { relatedProviderIds: definition.relatedProviderIds }
          : {}),
      ...(variant.usage !== undefined
        ? { usage: variant.usage }
        : definition.usage !== undefined
          ? { usage: definition.usage }
          : {}),
      ...(variant.credentials !== undefined
        ? { credentials: variant.credentials }
        : definition.credentials !== undefined
          ? { credentials: definition.credentials }
          : {}),
      baseUrl: variant.baseUrl,
      protocol: variant.protocol,
      ...(variant.apiFlavor !== undefined ? { apiFlavor: variant.apiFlavor } : {}),
      models,
      ...(variant.modelApi !== undefined
        ? { modelApi: variant.modelApi }
        : definition.modelApi !== undefined
          ? { modelApi: definition.modelApi }
          : {}),
      ...(variant.apiKeyUrl !== undefined
        ? { apiKeyUrl: variant.apiKeyUrl }
        : definition.apiKeyUrl !== undefined
          ? { apiKeyUrl: definition.apiKeyUrl }
          : {}),
      ...(variant.usageUrl !== undefined
        ? { usageUrl: variant.usageUrl }
        : definition.usageUrl !== undefined
          ? { usageUrl: definition.usageUrl }
          : {}),
      ...(variant.docsUrl !== undefined
        ? { docsUrl: variant.docsUrl }
        : definition.docsUrl !== undefined
          ? { docsUrl: definition.docsUrl }
          : {}),
      ...(variant.description !== undefined
        ? { description: variant.description }
        : definition.description !== undefined
          ? { description: definition.description }
          : {}),
      ...(variant.descriptionKey !== undefined
        ? { descriptionKey: variant.descriptionKey }
        : definition.descriptionKey !== undefined
          ? { descriptionKey: definition.descriptionKey }
          : {}),
      groupLocalId: definition.id,
      groupName: definition.name,
      ...(definition.nameKey !== undefined ? { groupNameKey: definition.nameKey } : {}),
      ...(definition.description !== undefined ? { groupDescription: definition.description } : {}),
      ...(definition.descriptionKey !== undefined
        ? { groupDescriptionKey: definition.descriptionKey }
        : {}),
      ...(variant.region !== undefined ? { region: variant.region } : {}),
    })
  })
}

const ALLOWED_ICON_EXTENSIONS = new Set(["png", "svg", "webp", "jpg", "jpeg", "gif", "avif", "ico"])

function validateSubscriptionIconPath(value: unknown, fieldName: string): void {
  if (typeof value !== "string") throw new Error(`Invalid subscription ${fieldName}`)
  const trimmed = value.trim()
  if (
    !trimmed ||
    trimmed !== value ||
    trimmed.length > 256 ||
    /[\u0000-\u001f\u007f]/.test(trimmed) ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    /^[A-Za-z]:/.test(trimmed) ||
    /^[A-Za-z][A-Za-z0-9+.-]*:/.test(trimmed)
  ) {
    throw new Error(`Invalid subscription ${fieldName}`)
  }
  const lower = trimmed.toLowerCase()
  if (lower.includes("%2e") || lower.includes("%2f") || lower.includes("%5c")) {
    throw new Error(`Invalid subscription ${fieldName}`)
  }
  const segments = trimmed.replaceAll("\\", "/").split("/")
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new Error(`Invalid subscription ${fieldName}`)
  }
  const ext = segments[segments.length - 1]?.split(".").pop()?.toLowerCase()
  if (!ext || !ALLOWED_ICON_EXTENSIONS.has(ext)) {
    throw new Error(`Unsupported subscription ${fieldName} image format`)
  }
}

function validateSubscriptionParserPath(value: unknown): void {
  if (typeof value !== "string") throw new Error("Invalid subscription usage parser entry")
  const trimmed = value.trim()
  if (
    !trimmed ||
    trimmed !== value ||
    trimmed.length > 256 ||
    /[\u0000-\u001f\u007f]/.test(trimmed) ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    /^[A-Za-z]:/.test(trimmed) ||
    /^[A-Za-z][A-Za-z0-9+.-]*:/.test(trimmed)
  ) {
    throw new Error("Invalid subscription usage parser entry")
  }
  const lower = trimmed.toLowerCase()
  if (lower.includes("%2e") || lower.includes("%2f") || lower.includes("%5c")) {
    throw new Error("Invalid subscription usage parser entry")
  }
  const segments = trimmed.replaceAll("\\", "/").split("/")
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new Error("Invalid subscription usage parser entry")
  }
  const ext = segments[segments.length - 1]?.split(".").pop()?.toLowerCase()
  if (!ext || !["js", "mjs", "cjs"].includes(ext)) {
    throw new Error("Subscription usage parser entry must be a compiled .js/.mjs/.cjs file")
  }
}

/**
 * Guard plugin-supplied credential field regexes against catastrophic
 * backtracking (ReDoS). Rejects backreferences, lookarounds, and nested
 * quantifiers such as `(a+)+`, `(a*)*`, `(\w+){2,}`, or `(a|b+)+`.
 */
export function isSafeCredentialFieldPattern(pattern: string): boolean {
  if (typeof pattern !== "string" || !pattern || pattern.length > 128) return false
  if (/[\u0000-\u001f\u007f]/.test(pattern)) return false
  // Disallow backreferences (\1..\9) and lookarounds ((?=...), (?!...), (?<=...), (?<!...)).
  if (/\\[1-9]|\(\?(?:<?[=!])/.test(pattern)) return false
  // Track character classes and nested groups to reject any quantified group
  // that itself contains a quantifier (`+`, `*`, `{m,n}`) or alternation with quantifier.
  let inCharClass = false
  const groupHasQuantifier: boolean[] = []
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === "\\") {
      i += 1
      continue
    }
    if (inCharClass) {
      if (ch === "]") inCharClass = false
      continue
    }
    if (ch === "[") {
      inCharClass = true
      continue
    }
    if (ch === "(") {
      groupHasQuantifier.push(false)
      continue
    }
    if (ch === ")") {
      const hadInnerQuantifier = groupHasQuantifier.pop() ?? false
      const next = pattern[i + 1]
      const groupQuantified = next === "+" || next === "*" || next === "{"
      if (hadInnerQuantifier && groupQuantified) return false
      if ((hadInnerQuantifier || groupQuantified) && groupHasQuantifier.length > 0) {
        groupHasQuantifier[groupHasQuantifier.length - 1] = true
      }
      continue
    }
    if (ch === "+" || ch === "*" || ch === "{") {
      const prev = pattern[i - 1]
      if (prev === "+" || prev === "*" || prev === "}") return false
      if (groupHasQuantifier.length > 0) {
        groupHasQuantifier[groupHasQuantifier.length - 1] = true
      }
    }
  }
  try {
    new RegExp(pattern)
    return true
  } catch {
    return false
  }
}

function validateOptionalShortText(value: unknown, fieldName: string, maxLen = 512): void {
  if (value === undefined) return
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > maxLen ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    throw new Error(`Invalid subscription ${fieldName}`)
  }
}

function validateCredentialsSchema(schema: SubscriptionCredentialsSchema): void {
  validateUsageJson(schema)
  const record = declarativeRecord(schema, [
    "title",
    "titleKey",
    "hint",
    "hintKey",
    "missingHint",
    "missingHintKey",
    "extra",
  ])
  validateOptionalShortText(record.title, "credentials.title", 120)
  validateOptionalShortText(record.hint, "credentials.hint", 512)
  validateOptionalShortText(record.missingHint, "credentials.missingHint", 512)
  if (record.titleKey !== undefined)
    validateLocalizationKey(record.titleKey, "credentials.titleKey")
  if (record.hintKey !== undefined) validateLocalizationKey(record.hintKey, "credentials.hintKey")
  if (record.missingHintKey !== undefined) {
    validateLocalizationKey(record.missingHintKey, "credentials.missingHintKey")
  }
  if (record.extra === undefined) return
  if (!Array.isArray(record.extra) || record.extra.length > 8) {
    throw new Error("Invalid subscription credentials.extra declaration")
  }
  const seenIds = new Set<string>()
  for (const rawField of record.extra) {
    const field = declarativeRecord(rawField, [
      "id",
      "kind",
      "scope",
      "required",
      "label",
      "labelKey",
      "placeholder",
      "placeholderKey",
      "help",
      "helpKey",
      "options",
      "pattern",
    ])
    if (
      typeof field.id !== "string" ||
      !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(field.id) ||
      UNSAFE_KEYS.has(field.id) ||
      seenIds.has(field.id)
    ) {
      throw new Error("Invalid subscription credential field id")
    }
    seenIds.add(field.id)
    if (!["secret", "text", "select"].includes(field.kind as string)) {
      throw new Error("Invalid subscription credential field kind")
    }
    if (field.scope !== "usage") {
      throw new Error("Subscription extra credential fields must be usage-scoped")
    }
    if (field.required !== undefined && typeof field.required !== "boolean") {
      throw new Error("Invalid subscription credential field required flag")
    }
    validateOptionalShortText(field.label, "credentials.extra.label", 120)
    validateOptionalShortText(field.placeholder, "credentials.extra.placeholder", 120)
    validateOptionalShortText(field.help, "credentials.extra.help", 512)
    if (field.labelKey !== undefined) {
      validateLocalizationKey(field.labelKey, "credentials.extra.labelKey")
    }
    if (field.placeholderKey !== undefined) {
      validateLocalizationKey(field.placeholderKey, "credentials.extra.placeholderKey")
    }
    if (field.helpKey !== undefined) {
      validateLocalizationKey(field.helpKey, "credentials.extra.helpKey")
    }
    if (field.label === undefined && field.labelKey === undefined) {
      throw new Error("Subscription credential field requires label or labelKey")
    }
    if (field.pattern !== undefined) {
      if (typeof field.pattern !== "string" || !isSafeCredentialFieldPattern(field.pattern)) {
        throw new Error("Invalid subscription credential field pattern")
      }
    }
    if (field.kind === "select") {
      if (
        !Array.isArray(field.options) ||
        field.options.length === 0 ||
        field.options.length > 32
      ) {
        throw new Error("Select credential field requires 1-32 options")
      }
      const seenValues = new Set<string>()
      for (const rawOption of field.options) {
        const option = declarativeRecord(rawOption, ["value", "label", "labelKey"])
        if (
          typeof option.value !== "string" ||
          !option.value ||
          option.value.length > 128 ||
          seenValues.has(option.value)
        ) {
          throw new Error("Invalid select credential option value")
        }
        seenValues.add(option.value)
        validateOptionalShortText(option.label, "credentials.extra.options.label", 120)
        if (option.labelKey !== undefined) {
          validateLocalizationKey(option.labelKey, "credentials.extra.options.labelKey")
        }
        if (option.label === undefined && option.labelKey === undefined) {
          throw new Error("Select credential option requires label or labelKey")
        }
      }
    } else if (field.options !== undefined) {
      throw new Error("Only select credential fields may declare options")
    }
  }
}

function validateLocalizationKey(value: unknown, fieldName: string): void {
  if (
    typeof value !== "string" ||
    !value ||
    value.length > 128 ||
    !/^[A-Za-z0-9_.-]+$/.test(value) ||
    value.split(".").some((segment) => !segment || UNSAFE_KEYS.has(segment))
  ) {
    throw new Error(`Invalid subscription ${fieldName}`)
  }
}

function validateSingleSubscriptionProvider(
  definition: PluginSubscriptionProviderSingleDefinition
): void {
  const fields = new Set([
    "id",
    "name",
    "nameKey",
    "baseUrl",
    "protocol",
    "apiFlavor",
    "models",
    "modelApi",
    "apiKeyUrl",
    "usageUrl",
    "docsUrl",
    "description",
    "descriptionKey",
    "billingMode",
    "brandId",
    "icon",
    "iconDark",
    "brandColor",
    "relatedProviderIds",
    "usage",
    "credentials",
  ])
  if (
    !definition ||
    typeof definition !== "object" ||
    Array.isArray(definition) ||
    Object.keys(definition).some((key) => !fields.has(key))
  )
    throw new Error("Subscription provider must contain only declarative setup fields")
  if (typeof definition.id !== "string" || !isValidSubscriptionProviderId(definition.id))
    throw new Error("Invalid subscription provider id")
  if (
    definition.billingMode !== undefined &&
    !["subscription", "pay-as-you-go"].includes(definition.billingMode)
  )
    throw new Error("Invalid subscription billing mode")
  if (
    definition.brandId !== undefined &&
    (typeof definition.brandId !== "string" || !/^[a-z][a-z0-9-]{0,63}$/.test(definition.brandId))
  )
    throw new Error("Invalid subscription brand id")
  if (definition.icon !== undefined) validateSubscriptionIconPath(definition.icon, "icon")
  if (definition.iconDark !== undefined)
    validateSubscriptionIconPath(definition.iconDark, "iconDark")
  if (
    definition.brandColor !== undefined &&
    (typeof definition.brandColor !== "string" || !/^#[0-9a-fA-F]{6}$/.test(definition.brandColor))
  )
    throw new Error("Invalid subscription brand color")
  if (definition.nameKey !== undefined) validateLocalizationKey(definition.nameKey, "nameKey")
  if (definition.descriptionKey !== undefined)
    validateLocalizationKey(definition.descriptionKey, "descriptionKey")
  if (
    definition.relatedProviderIds !== undefined &&
    (!Array.isArray(definition.relatedProviderIds) ||
      definition.relatedProviderIds.length > 32 ||
      definition.relatedProviderIds.some(
        (id) => typeof id !== "string" || !isValidSubscriptionProviderId(id)
      ) ||
      new Set(definition.relatedProviderIds).size !== definition.relatedProviderIds.length)
  )
    throw new Error("Invalid related provider ids")
  if (
    typeof definition.name !== "string" ||
    !definition.name.trim() ||
    definition.name.length > 120
  )
    throw new Error("Invalid subscription provider name")
  if (!["openai", "anthropic"].includes(definition.protocol))
    throw new Error("Unsupported subscription protocol")
  if (
    definition.apiFlavor !== undefined &&
    (definition.protocol !== "openai" || !["chat", "responses"].includes(definition.apiFlavor))
  )
    throw new Error("API flavor is supported only for OpenAI Chat or Responses")
  if (definition.modelApi !== undefined) {
    const api = definition.modelApi
    if (
      !api ||
      typeof api !== "object" ||
      Array.isArray(api) ||
      Object.keys(api).some((field) => !["list", "retrieve"].includes(field)) ||
      typeof api.list !== "boolean" ||
      (api.retrieve !== undefined && typeof api.retrieve !== "boolean")
    ) {
      throw new Error("Invalid subscription model API declaration")
    }
  }
  if (typeof definition.baseUrl !== "string" || !definition.baseUrl)
    throw new Error("Subscription endpoint is required")
  for (const [field, value] of Object.entries({
    baseUrl: definition.baseUrl,
    apiKeyUrl: definition.apiKeyUrl,
    usageUrl: definition.usageUrl,
    docsUrl: definition.docsUrl,
  })) {
    if (value === undefined) continue
    if (typeof value !== "string") throw new Error("Invalid subscription endpoint")
    const url = new URL(value)
    if (
      !["https:", "http:"].includes(url.protocol) ||
      (field === "baseUrl" &&
        definition.billingMode === "subscription" &&
        url.protocol !== "https:") ||
      url.username ||
      url.password ||
      (field === "baseUrl" && (url.hash || url.search))
    )
      throw new Error("Invalid subscription endpoint")
  }
  if (definition.usage !== undefined)
    validateUsageDefinition(definition.usage, definition.billingMode, definition.baseUrl)
  if (definition.credentials !== undefined) validateCredentialsSchema(definition.credentials)
  if (
    definition.description !== undefined &&
    (typeof definition.description !== "string" || definition.description.length > 2000)
  )
    throw new Error("Invalid subscription description")
  if (
    !Array.isArray(definition.models) ||
    definition.models.length === 0 ||
    definition.models.length > 500
  )
    throw new Error("At least one valid model is required")
  const ids = new Set<string>()
  for (const model of definition.models) {
    const entry = typeof model === "string" ? { id: model } : model
    validateModelDefinition(entry)
    if (ids.has(entry.id)) throw new Error("Duplicate subscription model id")
    ids.add(entry.id)
  }
}

export function validateSubscriptionProvider(
  definition: PluginSubscriptionProviderDefinition
): void {
  if (!definition || typeof definition !== "object" || Array.isArray(definition)) {
    throw new Error("Subscription provider must contain only declarative setup fields")
  }
  if (!("variants" in definition) || definition.variants === undefined) {
    validateSingleSubscriptionProvider(definition as PluginSubscriptionProviderSingleDefinition)
    return
  }

  const familyFields = new Set([
    "id",
    "name",
    "nameKey",
    "billingMode",
    "brandId",
    "icon",
    "iconDark",
    "brandColor",
    "relatedProviderIds",
    "usage",
    "credentials",
    "models",
    "modelApi",
    "apiKeyUrl",
    "usageUrl",
    "docsUrl",
    "description",
    "descriptionKey",
    "variants",
  ])
  if (Object.keys(definition).some((key) => !familyFields.has(key))) {
    throw new Error("Subscription provider must contain only declarative setup fields")
  }
  if (typeof definition.id !== "string" || !isValidSubscriptionProviderId(definition.id)) {
    throw new Error("Invalid subscription provider id")
  }
  if (
    typeof definition.name !== "string" ||
    !definition.name.trim() ||
    definition.name.length > 120
  ) {
    throw new Error("Invalid subscription provider name")
  }
  if (definition.nameKey !== undefined) validateLocalizationKey(definition.nameKey, "nameKey")
  if (
    definition.description !== undefined &&
    (typeof definition.description !== "string" || definition.description.length > 2000)
  ) {
    throw new Error("Invalid subscription description")
  }
  if (definition.descriptionKey !== undefined) {
    validateLocalizationKey(definition.descriptionKey, "descriptionKey")
  }
  if (definition.icon !== undefined) validateSubscriptionIconPath(definition.icon, "icon")
  if (definition.iconDark !== undefined) {
    validateSubscriptionIconPath(definition.iconDark, "iconDark")
  }
  if (
    definition.brandColor !== undefined &&
    (typeof definition.brandColor !== "string" || !/^#[0-9a-fA-F]{6}$/.test(definition.brandColor))
  ) {
    throw new Error("Invalid subscription brand color")
  }
  if (
    definition.brandId !== undefined &&
    (typeof definition.brandId !== "string" || !/^[a-z][a-z0-9-]{0,63}$/.test(definition.brandId))
  ) {
    throw new Error("Invalid subscription brand id")
  }
  if (
    definition.billingMode !== undefined &&
    !["subscription", "pay-as-you-go"].includes(definition.billingMode)
  ) {
    throw new Error("Invalid subscription billing mode")
  }
  if (
    !Array.isArray(definition.variants) ||
    definition.variants.length === 0 ||
    definition.variants.length > 32
  ) {
    throw new Error("Subscription provider variants must be a non-empty array of at most 32 items")
  }

  const variantFields = new Set([
    "id",
    "name",
    "nameKey",
    "region",
    "protocol",
    "apiFlavor",
    "baseUrl",
    "icon",
    "iconDark",
    "brandColor",
    "brandId",
    "models",
    "modelApi",
    "apiKeyUrl",
    "usageUrl",
    "docsUrl",
    "description",
    "descriptionKey",
    "relatedProviderIds",
    "usage",
    "credentials",
  ])
  const seenVariantIds = new Set<string>()
  for (const variant of definition.variants) {
    if (
      !variant ||
      typeof variant !== "object" ||
      Array.isArray(variant) ||
      Object.keys(variant).some((key) => !variantFields.has(key))
    ) {
      throw new Error("Subscription provider variant must contain only declarative setup fields")
    }
    if (
      variant.region !== undefined &&
      (typeof variant.region !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(variant.region))
    ) {
      throw new Error("Invalid subscription provider variant region")
    }
    if (typeof variant.id !== "string" || seenVariantIds.has(variant.id)) {
      throw new Error("Duplicate subscription provider variant id")
    }
    seenVariantIds.add(variant.id)
  }

  for (const expanded of expandPluginSubscriptionProviders(definition)) {
    const {
      groupLocalId: _groupLocalId,
      groupName: _groupName,
      groupNameKey: _groupNameKey,
      groupDescription: _groupDescription,
      groupDescriptionKey: _groupDescriptionKey,
      region: _region,
      ...single
    } = expanded
    validateSingleSubscriptionProvider(single)
  }
}

const UNSAFE_KEYS = new Set(["__proto__", "prototype", "constructor"])

function declarativeRecord(value: unknown, fields: readonly string[]): Record<string, unknown> {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !fields.includes(key) || UNSAFE_KEYS.has(key))
  )
    throw new Error("Invalid subscription usage declaration")
  return value as Record<string, unknown>
}

/** Reject callbacks, custom prototypes, accessors, cycles, and oversized manifest payloads. */
function validateUsageJson(value: unknown, depth = 0, budget = { remaining: 2048 }): void {
  if (depth > 12 || --budget.remaining < 0)
    throw new Error("Subscription usage declaration is too large")
  if (value === null || typeof value === "boolean") return
  if (typeof value === "string" && value.length <= 4096) return
  if (typeof value === "number" && Number.isFinite(value)) return
  if (!value || typeof value !== "object")
    throw new Error("Subscription usage must contain only JSON data")
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== null) {
    // structuredClone and plugin isolation may supply plain objects from another realm.
    const constructor = Object.getOwnPropertyDescriptor(prototype, "constructor")?.value
    const expectedConstructor = Array.isArray(value) ? Array : Object
    if (
      typeof constructor !== "function" ||
      Function.prototype.toString.call(constructor) !==
        Function.prototype.toString.call(expectedConstructor)
    )
      throw new Error("Invalid subscription usage object")
  }
  for (const key of Reflect.ownKeys(value)) {
    if (Array.isArray(value) && key === "length") continue
    if (typeof key !== "string" || UNSAFE_KEYS.has(key))
      throw new Error("Invalid subscription usage property")
    const property = Object.getOwnPropertyDescriptor(value, key)!
    if (!property.enumerable || !("value" in property))
      throw new Error("Subscription usage must contain only JSON data")
    validateUsageJson(property.value, depth + 1, budget)
  }
}

function validateUsagePath(value: unknown): void {
  if (
    typeof value !== "string" ||
    value.length > 256 ||
    !/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/.test(value) ||
    value.split(".").some((key) => UNSAFE_KEYS.has(key))
  )
    throw new Error("Invalid subscription usage extraction path")
}

function validatePositiveScale(value: unknown): void {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 1e12)
    throw new Error("Invalid subscription usage scale")
}

const VOLCENGINE_USAGE_PRODUCTS = new Set<string>([
  "agent-plan",
  "coding-plan",
  "agent-plan-team",
  "coding-plan-team",
])

function validateUsageDefinition(
  definition: SubscriptionUsageDefinition,
  billingMode: SubscriptionBillingMode | undefined,
  baseUrl?: string
): void {
  validateUsageJson(definition)
  if (
    definition &&
    typeof definition === "object" &&
    !Array.isArray(definition) &&
    "adapter" in definition
  ) {
    const adapterUsage = declarativeRecord(definition, ["adapter", "product"])
    if (adapterUsage.adapter !== "volcengine-ark") {
      throw new Error("Unsupported subscription usage adapter")
    }
    if (billingMode !== "subscription") {
      throw new Error("Volcengine usage adapter requires subscription billing mode")
    }
    if (
      typeof adapterUsage.product !== "string" ||
      !VOLCENGINE_USAGE_PRODUCTS.has(adapterUsage.product)
    ) {
      throw new Error("Invalid Volcengine subscription usage product")
    }
    let host = ""
    try {
      host = baseUrl ? new URL(baseUrl).hostname : ""
    } catch {
      host = ""
    }
    if (!isVolcengineHost(host) && !isBytePlusHost(host)) {
      throw new Error("Volcengine usage adapter requires a Volcengine or BytePlus endpoint")
    }
    return
  }
  const usage = declarativeRecord(definition, ["baseUrl", "request", "extract", "parser"])
  if (usage.extract === undefined && usage.parser === undefined) {
    throw new Error("Subscription usage requires extract or parser")
  }
  if (usage.parser !== undefined) {
    const parser = declarativeRecord(usage.parser, ["entry", "export"])
    validateSubscriptionParserPath(parser.entry)
    if (
      parser.export !== undefined &&
      (typeof parser.export !== "string" ||
        !/^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/.test(parser.export) ||
        UNSAFE_KEYS.has(parser.export))
    ) {
      throw new Error("Invalid subscription usage parser export")
    }
  }
  if (usage.baseUrl !== undefined) {
    if (typeof usage.baseUrl !== "string") throw new Error("Invalid subscription usage endpoint")
    const url = new URL(usage.baseUrl)
    if (
      !["http:", "https:"].includes(url.protocol) ||
      (billingMode === "subscription" && url.protocol !== "https:") ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      /[{}\u0000-\u0020\u007f]/.test(usage.baseUrl)
    )
      throw new Error("Invalid subscription usage endpoint")
  }
  const request = declarativeRecord(usage.request, [
    "path",
    "method",
    "useBaseUrlOrigin",
    "headers",
  ])
  if (
    typeof request.path !== "string" ||
    request.path.length > 1024 ||
    !/^\/(?!\/)[A-Za-z0-9_./~-]*$/.test(request.path) ||
    request.path.split("/").some((part) => part === "." || part === "..") ||
    (request.method !== undefined && request.method !== "GET") ||
    (request.useBaseUrlOrigin !== undefined && typeof request.useBaseUrlOrigin !== "boolean")
  )
    throw new Error("Invalid subscription usage request")
  if (request.headers !== undefined) {
    const headers = declarativeRecord(request.headers, Object.keys(request.headers as object))
    if (Object.keys(headers).length > 24) throw new Error("Too many subscription usage headers")
    const seen = new Set<string>()
    for (const [name, value] of Object.entries(headers)) {
      const lower = name.toLowerCase()
      if (
        name.length > 128 ||
        !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) ||
        [
          "host",
          "cookie",
          "set-cookie",
          "proxy-authorization",
          "connection",
          "content-length",
          "transfer-encoding",
        ].includes(lower) ||
        lower.startsWith("x-cognia-") ||
        seen.has(lower) ||
        typeof value !== "string" ||
        value.length > 2048 ||
        /[\u0000-\u001f\u007f]/.test(value) ||
        /[{}]/.test(value.replaceAll("{{token}}", ""))
      )
        throw new Error("Invalid subscription usage header")
      seen.add(lower)
    }
  }
  if (usage.extract === undefined) return
  const extract = declarativeRecord(usage.extract, [
    "kind",
    "windows",
    "totalPath",
    "usedPath",
    "remainingPath",
    "unit",
    "currency",
    "scale",
  ])
  if (extract.kind === "window") {
    if (Object.keys(extract).some((key) => !["kind", "windows"].includes(key)))
      throw new Error("Invalid subscription usage window extraction")
    if (!Array.isArray(extract.windows) || !extract.windows.length || extract.windows.length > 16)
      throw new Error("Invalid subscription usage windows")
    const ids = new Set<string>()
    for (const raw of extract.windows) {
      const window = declarativeRecord(raw, [
        "id",
        "labelKey",
        "label",
        "usedPctPath",
        "usedPctScale",
        "invert",
        "usedPath",
        "totalPath",
        "remainingPath",
        "select",
        "resetAtPath",
        "resetUnit",
        "windowSecondsPath",
      ])
      if (
        typeof window.id !== "string" ||
        !/^[a-z][a-z0-9_-]{0,63}$/.test(window.id) ||
        ids.has(window.id)
      )
        throw new Error("Invalid subscription usage window id")
      ids.add(window.id)
      if (window.labelKey !== undefined) validateUsagePath(window.labelKey)
      if (window.label !== undefined) {
        if (
          typeof window.label !== "string" ||
          !window.label.trim() ||
          window.label.length > 120 ||
          /[\u0000-\u001f\u007f]/.test(window.label)
        ) {
          throw new Error("Invalid subscription usage window label")
        }
      }
      if (window.labelKey === undefined && window.label === undefined) {
        throw new Error("Subscription usage window requires labelKey or label")
      }
      for (const field of [
        "usedPctPath",
        "usedPath",
        "totalPath",
        "remainingPath",
        "resetAtPath",
        "windowSecondsPath",
      ]) {
        if (window[field] !== undefined) validateUsagePath(window[field])
      }
      if (!window.usedPctPath && !(window.totalPath && (window.usedPath || window.remainingPath)))
        throw new Error("Subscription usage window requires a utilization expression")
      if (window.usedPctScale !== undefined) {
        validatePositiveScale(window.usedPctScale)
        if (!window.usedPctPath) throw new Error("Usage scale requires a percentage path")
      }
      if (
        window.invert !== undefined &&
        (typeof window.invert !== "boolean" || !window.usedPctPath)
      )
        throw new Error("Invalid subscription usage inversion")
      if (
        window.resetUnit !== undefined &&
        (!window.resetAtPath ||
          !["unix", "ms", "iso", "relativeSeconds"].includes(window.resetUnit as string))
      )
        throw new Error("Invalid subscription usage reset unit")
      if (window.select !== undefined) {
        const select = declarativeRecord(window.select, ["arrayPath", "by", "equals"])
        validateUsagePath(select.arrayPath)
        validateUsagePath(select.by)
        if (!(
          (typeof select.equals === "string" && select.equals.length <= 256) ||
          (typeof select.equals === "number" && Number.isFinite(select.equals))
        ))
          throw new Error("Invalid subscription usage window selector")
      }
    }
  } else if (extract.kind === "balance") {
    if (extract.windows !== undefined) throw new Error("Invalid subscription balance extraction")
    for (const field of ["totalPath", "usedPath", "remainingPath"]) {
      if (extract[field] !== undefined) validateUsagePath(extract[field])
    }
    if (!extract.totalPath && !extract.usedPath && !extract.remainingPath)
      throw new Error("Subscription balance requires an extraction path")
    if (extract.scale !== undefined) validatePositiveScale(extract.scale)
    for (const field of ["unit", "currency"]) {
      const value = extract[field]
      if (
        value !== undefined &&
        (typeof value !== "string" || !/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(value))
      )
        throw new Error("Invalid subscription usage unit")
    }
  } else throw new Error("Invalid subscription usage extraction kind")
}

const MODEL_BOOLEAN_FIELDS = [
  "supportsTools",
  "supportsVision",
  "supportsAudio",
  "supportsVideo",
  "supportsStreaming",
  "supportsReasoning",
  "supportsImageGeneration",
  "supportsEmbedding",
  "supportsStructuredOutput",
] as const

function validateModelDefinition(model: SubscriptionModelDefinition): void {
  const fields = new Set([
    "id",
    "name",
    "contextLength",
    "maxOutputTokens",
    "maxInputTokens",
    "pricing",
    ...MODEL_BOOLEAN_FIELDS,
  ])
  if (
    !model ||
    typeof model !== "object" ||
    Array.isArray(model) ||
    Object.keys(model).some((field) => !fields.has(field)) ||
    typeof model.id !== "string" ||
    !model.id.trim() ||
    model.id !== model.id.trim() ||
    model.id.length > 256 ||
    /[\r\n\u0000]/.test(model.id)
  )
    throw new Error("Invalid subscription model")
  if (
    model.name !== undefined &&
    (typeof model.name !== "string" || !model.name.trim() || model.name.length > 256)
  )
    throw new Error("Invalid subscription model name")
  for (const field of ["contextLength", "maxInputTokens", "maxOutputTokens"] as const) {
    if (model[field] !== undefined && (!Number.isSafeInteger(model[field]) || model[field]! <= 0))
      throw new Error("Model token limits must be positive integers")
  }
  for (const field of MODEL_BOOLEAN_FIELDS) {
    if (model[field] !== undefined && typeof model[field] !== "boolean")
      throw new Error("Invalid model capability")
  }
  if (model.pricing !== undefined) {
    const pricingFields = new Set([
      "promptPer1M",
      "completionPer1M",
      "cachedInputPer1M",
      "cacheCreationPer1M",
      "batchInputPer1M",
      "batchOutputPer1M",
      "audioInputPer1M",
      "audioOutputPer1M",
      "perPageUsd",
      "perCharUsd",
      "perContainerHourUsd",
      "freeContainerHoursPerMonth",
      "perRequestUsd",
      "currency",
    ])
    if (!model.pricing || typeof model.pricing !== "object" || Array.isArray(model.pricing))
      throw new Error("Invalid model pricing")
    for (const [key, value] of Object.entries(model.pricing)) {
      if (!pricingFields.has(key)) throw new Error("Invalid model pricing field")
      if (key === "currency") {
        if (value !== "USD" && value !== "CNY") throw new Error("Invalid pricing currency")
      } else if (key === "perRequestUsd") {
        if (
          !value ||
          typeof value !== "object" ||
          Array.isArray(value) ||
          Object.values(value).some(
            (cost) => typeof cost !== "number" || !Number.isFinite(cost) || cost < 0
          )
        )
          throw new Error("Invalid request pricing")
      } else if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
        throw new Error("Invalid model price")
    }
  }
}
