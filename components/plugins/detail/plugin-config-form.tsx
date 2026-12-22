"use client"

// Renders `manifest.configSchema` (a JSON-Schema-shaped descriptor) into a
// shadcn-driven form. Supports:
//   - primitives: string / number / integer / boolean
//   - enum (string with `enum`)
//   - array of string  (newline-separated)
//   - nested object    (`type: "object"`, recursively rendered)
//   - array of object  (`type: "array"`, `items.type === "object"`)
//   - oneOf / anyOf    (radio-switched sub-form per variant)
//   - field validation: pattern + patternMessage, minLength / maxLength,
//                       min / max, format: email | url | uri
//
// The detail pane's Configure tab edits the plugin's settings in two scopes
// (ADR-0271 §7): Global, the plugin's own saved config, and Workspace, the
// config the cogset bound to the open workspace gives it. Both save through
// `savePluginConfig(id, scope, …)`, which validates against the schema, keeps
// credentials in the keychain where there is one, writes through to the
// applied cogset and records the `$ENV:` references the person typed, so they
// resolve. Form and JSON views edit one draft; each top-level field marks an
// unsaved edit and a saved value that differs from the default (with a reset
// that goes back to it); credentials have their own card with the connection
// test; a sticky bar counts the unsaved changes and saves or discards them.
//
// `useConfigSchemaForm` + `ConfigSchemaFields` are exported so the
// marketplace pre-install step renders a plugin's settings with THIS renderer
// (nested objects, enums, secrets, validation) instead of a second, weaker
// parser that only knew string / number / boolean.
//
// Nesting is drawn with a left rule and a small muted heading, never a boxed
// panel: object groups, array items and oneOf blocks used to be bordered,
// tinted boxes that nested three deep inside the detail pane's Configure tab.
// Array items are split by hairlines and named by a localized index.

import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react"
import { useLocale, useTranslations } from "next-intl"
import { RotateCcwIcon } from "lucide-react"
import { toast } from "sonner"

import { useCogsets } from "@/hooks/plugins/use-cogsets"
import { useLocalizedPluginText } from "@/hooks/plugins/use-localized-plugin-text"
import { usePluginConfigScopes } from "@/hooks/plugins/use-plugin-config-scopes"
import { usePluginRow } from "@/hooks/plugins/use-plugin-row"
import { usePluginSettingsErrorText } from "@/hooks/plugins/use-plugin-settings-error-text"
import {
  VARIANT_ID_FIELD,
  localizeConfigSchema,
  variantSourceId,
} from "@/lib/plugin/i18n/config-schema-text"
import { PluginSurface } from "@/components/plugins/plugin-surface"
import {
  loadConfigComponent,
  type ConfigComponent,
} from "@/lib/plugin/bridge/config-component-bridge"
import {
  isBoundWorkspaceScope,
  savePluginConfig,
  type PluginConfigScope,
  type PluginConfigScopes,
  type PluginConfigTarget,
} from "@/lib/plugin/cogset/config-scopes"
import {
  PLUGIN_CONFIG_KEYCHAIN_REFERENCE,
  getManifestConfigDefaultAt,
  getPluginSecretStorage,
  parsePluginConfigEnvReference,
} from "@/lib/plugin/core/config-references"
import { validatePluginConfig } from "@/lib/plugin/core/basic-validation"
import { isMirroredPluginClient } from "@/lib/plugin/core/mirrored-client"
import type { PluginConfigSchema, PluginManifest } from "@cognia/plugin-contract/types/plugin/plugin"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Surface } from "@/components/surface/surface"
import { PluginDetailGroup, PluginDetailNone } from "./plugin-detail-group"
import { PluginConfigCredentials } from "./plugin-config-credentials"
import {
  ConfigEnvReferenceContext,
  PluginConfigEnvReferenceStatus,
  type ConfigEnvReferenceContextValue,
} from "./plugin-config-env-reference"
import { PluginConfigJsonEditor } from "./plugin-config-json-editor"
import {
  PluginConfigScopeBar,
  PluginConfigScopeNotice,
  type PluginConfigView,
} from "./plugin-config-scope-bar"
import { SecretInput } from "./plugin-config-secret-input"
import type { PluginRow } from "@/lib/db/plugin-types"

type FieldType =
  | "string"
  | "number"
  | "boolean"
  | "enum"
  | "array"
  | "object"
  | "objectArray"
  | "oneOf"
  | "unsupported"

interface FieldValidator {
  pattern?: string
  patternMessage?: string
  minLength?: number
  maxLength?: number
  min?: number
  max?: number
  format?: "email" | "url" | "uri"
}

interface OneOfVariant {
  /**
   * The identity persisted as `__variant`. It is the variant's SOURCE text
   * (`title`, else `label`, else `titleKey`; recorded by `localizeConfigSchema`
   * as `x-cognia-variantId`), or `variant_<n>` when it has none, and never
   * changes with the UI language. The `variant_<n>` fallback is an id, never a
   * label: the user sees `title` or the localized `variantFallback` instead.
   */
  key: string
  /** The plugin-authored name, when the variant has one. */
  title?: string
  /** 1-based position, for the localized fallback name. */
  index: number
  fields: Record<string, SchemaField>
}

export interface SchemaField {
  type: FieldType
  default?: unknown
  description?: string
  enumValues?: string[]
  /** Populated when `type === "object"` or `type === "objectArray"`. */
  children?: Record<string, SchemaField>
  /** Populated when `type === "oneOf"`. */
  variants?: OneOfVariant[]
  validators?: FieldValidator
  raw: Record<string, unknown>
}

export interface SchemaShape {
  fields: Record<string, SchemaField>
  unknown: boolean
}

function parseSchema(schema: unknown): SchemaShape {
  if (!schema || typeof schema !== "object") return { fields: {}, unknown: true }
  const root = schema as Record<string, unknown>
  if (root.type !== "object" || typeof root.properties !== "object") {
    return { fields: {}, unknown: true }
  }
  return { fields: parseObjectProperties(root), unknown: false }
}

function parseValidators(prop: Record<string, unknown>): FieldValidator | undefined {
  const v: FieldValidator = {}
  if (typeof prop.pattern === "string") v.pattern = prop.pattern
  if (typeof prop.patternMessage === "string") v.patternMessage = prop.patternMessage
  if (typeof prop.minLength === "number") v.minLength = prop.minLength
  if (typeof prop.maxLength === "number") v.maxLength = prop.maxLength
  if (typeof prop.minimum === "number") v.min = prop.minimum
  if (typeof prop.min === "number") v.min = prop.min
  if (typeof prop.maximum === "number") v.max = prop.maximum
  if (typeof prop.max === "number") v.max = prop.max
  if (prop.format === "email" || prop.format === "url" || prop.format === "uri") {
    v.format = prop.format
  }
  return Object.keys(v).length > 0 ? v : undefined
}

function describe(prop: Record<string, unknown>): string | undefined {
  if (typeof prop.description === "string") return prop.description
  // markdownDescription is rendered as plain text here (untrusted plugin input
  // is not passed through a markdown renderer); it is preferable to losing it.
  if (typeof prop.markdownDescription === "string") return prop.markdownDescription
  return undefined
}

/**
 * Field entries sorted by the VS Code-style `order` (ascending; entries without
 * an `order` sort last). Array.sort is stable, so declaration order is the
 * tiebreaker.
 */
function orderedFieldEntries(fields: Record<string, SchemaField>): [string, SchemaField][] {
  return Object.entries(fields).sort((a, b) => {
    const oa =
      typeof a[1].raw.order === "number" ? (a[1].raw.order as number) : Number.POSITIVE_INFINITY
    const ob =
      typeof b[1].raw.order === "number" ? (b[1].raw.order as number) : Number.POSITIVE_INFINITY
    return oa - ob
  })
}

function parseObjectProperties(schema: Record<string, unknown>): Record<string, SchemaField> {
  const props = schema.properties as Record<string, Record<string, unknown>> | undefined
  if (!props) return {}
  const fields: Record<string, SchemaField> = {}
  for (const [key, value] of Object.entries(props)) {
    if (value && typeof value === "object") {
      fields[key] = parseField(value)
    }
  }
  return fields
}

function parseOneOfVariants(variantsRaw: unknown): OneOfVariant[] | undefined {
  if (!Array.isArray(variantsRaw)) return undefined
  const variants: OneOfVariant[] = []
  for (let i = 0; i < variantsRaw.length; i++) {
    const v = variantsRaw[i]
    if (!v || typeof v !== "object") continue
    const obj = v as Record<string, unknown>
    if (obj.type !== "object") continue
    const titleRaw = obj.title ?? obj.label
    const title = typeof titleRaw === "string" ? titleRaw : undefined
    const recordedId = obj[VARIANT_ID_FIELD]
    const key =
      typeof recordedId === "string" && recordedId.length > 0
        ? recordedId
        : (variantSourceId(obj) ?? `variant_${i + 1}`)
    variants.push({
      key,
      title,
      index: i + 1,
      fields: parseObjectProperties(obj),
    })
  }
  return variants.length > 0 ? variants : undefined
}

function parseField(prop: Record<string, unknown>): SchemaField {
  // oneOf / anyOf comes first — a `{ type: "object", oneOf: [...] }`
  // schema is meaningful as a oneOf, not as a plain object.
  const oneOfRaw = prop.oneOf ?? prop.anyOf
  if (Array.isArray(oneOfRaw)) {
    const variants = parseOneOfVariants(oneOfRaw)
    if (variants) {
      return {
        type: "oneOf",
        description: describe(prop),
        variants,
        raw: prop,
      }
    }
  }
  if (Array.isArray(prop.enum) && prop.enum.every((v) => typeof v === "string")) {
    return {
      type: "enum",
      default: prop.default,
      description: describe(prop),
      enumValues: prop.enum as string[],
      validators: parseValidators(prop),
      raw: prop,
    }
  }
  if (prop.type === "string") {
    return {
      type: "string",
      default: typeof prop.default === "string" ? prop.default : "",
      description: describe(prop),
      validators: parseValidators(prop),
      raw: prop,
    }
  }
  if (prop.type === "number" || prop.type === "integer") {
    return {
      type: "number",
      default: typeof prop.default === "number" ? prop.default : 0,
      description: describe(prop),
      validators: parseValidators(prop),
      raw: prop,
    }
  }
  if (prop.type === "boolean") {
    return {
      type: "boolean",
      default: typeof prop.default === "boolean" ? prop.default : false,
      description: describe(prop),
      raw: prop,
    }
  }
  if (prop.type === "object" && typeof prop.properties === "object") {
    return {
      type: "object",
      default: typeof prop.default === "object" && prop.default !== null ? prop.default : {},
      description: describe(prop),
      children: parseObjectProperties(prop),
      raw: prop,
    }
  }
  if (prop.type === "array") {
    const items = prop.items as Record<string, unknown> | undefined
    if (items?.type === "string") {
      return {
        type: "array",
        default: Array.isArray(prop.default) ? prop.default : [],
        description: describe(prop),
        validators: parseValidators(prop),
        raw: prop,
      }
    }
    if (items?.type === "object" && typeof items.properties === "object") {
      return {
        type: "objectArray",
        default: Array.isArray(prop.default) ? prop.default : [],
        description: describe(prop),
        children: parseObjectProperties(items),
        raw: prop,
      }
    }
  }
  return { type: "unsupported", raw: prop }
}

// ─────────────────────────────────────────────────────────────────────────────
// Runtime validation
// ─────────────────────────────────────────────────────────────────────────────

const FORMAT_PATTERNS: Record<NonNullable<FieldValidator["format"]>, RegExp> = {
  // Pragmatic — these don't try to be RFC-perfect; they catch obvious
  // typos and let the plugin do real verification server-side.
  email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
  url: /^https?:\/\/[^\s]+$/i,
  uri: /^[a-z][a-z0-9+.-]*:[^\s]+$/i,
}

const ENV_REFERENCE_PREFIX = "$ENV:"

/**
 * Translator for the `plugins.configForm` namespace. Validation messages are
 * user-facing, so they're produced through next-intl (`validation.*` keys)
 * rather than hard-coded English. A plugin-supplied `patternMessage` is the
 * one exception — the plugin owns that string, so it's surfaced verbatim.
 */
type ConfigFormTranslate = (key: string, values?: Record<string, string | number>) => string

function validateField(field: SchemaField, value: unknown, t: ConfigFormTranslate): string | null {
  if (typeof value === "string") {
    // A reference stands for a value kept elsewhere (an environment variable,
    // the keychain); format checks describe the real value, so they do not
    // apply to it. A half-typed reference is the one thing to flag.
    if (value.startsWith(ENV_REFERENCE_PREFIX)) {
      return parsePluginConfigEnvReference(value) === null ? t("validation.envName") : null
    }
    if (field.raw.secret === true && value === PLUGIN_CONFIG_KEYCHAIN_REFERENCE) return null
  }
  const v = field.validators
  if (!v) return null
  if (field.type === "string" || field.type === "enum") {
    if (typeof value !== "string") return null
    if (v.minLength !== undefined && value.length < v.minLength) {
      return t("validation.minLength", { min: v.minLength })
    }
    if (v.maxLength !== undefined && value.length > v.maxLength) {
      return t("validation.maxLength", { max: v.maxLength })
    }
    if (v.pattern) {
      try {
        if (!new RegExp(v.pattern).test(value)) {
          return v.patternMessage ?? t("validation.pattern", { pattern: v.pattern })
        }
      } catch {
        // Bad regex from the manifest — skip silently rather than crash.
      }
    }
    if (v.format && !FORMAT_PATTERNS[v.format].test(value)) {
      return t("validation.format", { format: v.format })
    }
  }
  if (field.type === "number") {
    const n = typeof value === "number" ? value : Number(value)
    if (Number.isNaN(n)) return t("validation.notNumber")
    if (v.min !== undefined && n < v.min) return t("validation.min", { min: v.min })
    if (v.max !== undefined && n > v.max) return t("validation.max", { max: v.max })
  }
  if (field.type === "array") {
    if (Array.isArray(value)) {
      if (v.minLength !== undefined && value.length < v.minLength) {
        return t("validation.minItems", { min: v.minLength })
      }
      if (v.maxLength !== undefined && value.length > v.maxLength) {
        return t("validation.maxItems", { max: v.maxLength })
      }
    }
  }
  return null
}

/**
 * Recursively collect per-field error messages so the form can disable
 * Save and surface inline messages. Returns a flat path → message map.
 */
function collectErrors(
  fields: Record<string, SchemaField>,
  values: Record<string, unknown>,
  t: ConfigFormTranslate,
  pathPrefix = ""
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, field] of Object.entries(fields)) {
    const path = pathPrefix ? `${pathPrefix}.${key}` : key
    const value = values[key]
    if (field.type === "object" && field.children) {
      Object.assign(
        out,
        collectErrors(field.children, (value as Record<string, unknown>) ?? {}, t, path)
      )
      continue
    }
    if (field.type === "objectArray" && field.children && Array.isArray(value)) {
      value.forEach((row, idx) => {
        Object.assign(
          out,
          collectErrors(
            field.children!,
            (row as Record<string, unknown>) ?? {},
            t,
            `${path}[${idx}]`
          )
        )
      })
      continue
    }
    const err = validateField(field, value, t)
    if (err) out[path] = err
  }
  return out
}

/**
 * The checks the host itself runs on save (`validatePluginConfig`) that the
 * field validators above do not cover: a required field left out, a value of
 * the wrong type, a value outside an enum. Keyed by the same paths.
 */
function collectSchemaErrors(
  rawSchema: unknown,
  values: Record<string, unknown>,
  t: ConfigFormTranslate
): Record<string, string> {
  const schema = rawSchema as PluginConfigSchema | undefined
  if (!schema || typeof schema !== "object" || typeof schema.properties !== "object") return {}
  const out: Record<string, string> = {}
  for (const error of validatePluginConfig(values, schema).errors) {
    if (out[error.field]) continue
    if (error.code === "required") out[error.field] = t("validation.required")
    else if (error.code === "invalid_type") out[error.field] = t("validation.invalidType")
    else if (error.code === "enum") out[error.field] = t("validation.enum")
  }
  return out
}

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

export interface ConfigSchemaFormState {
  schema: SchemaShape
  values: Record<string, unknown>
  setField: (key: string, value: unknown) => void
  /** Flat `path → message` map of validation failures. */
  errors: Record<string, string>
  hasErrors: boolean
  /** The values differ from the saved (or default) ones. */
  dirty: boolean
  /** Top-level keys whose value differs from the saved (or default) one. */
  dirtyKeys: string[]
  /** Back to the saved (or default) values. */
  reset: () => void
  /** Replace the whole draft (the JSON view). */
  replaceValues: (next: Record<string, unknown>) => void
  /** Forget the edit of one top-level key; it follows the saved value again. */
  discardField: (key: string) => void
  /**
   * A save of `submitted` landed and the plugin now has `savedConfig`. Edits
   * the save carried stop counting as edits even when the stored value is
   * not what was typed (a secret is stored as `$KEYCHAIN`, so the typed text
   * leaves the draft); edits made while the save ran are kept.
   */
  markSaved: (submitted: Record<string, unknown>, savedConfig: Record<string, unknown>) => void
}

interface DraftState {
  /** `JSON.stringify(base)`: the saved values move by content, not identity. */
  baseKey: string
  base: Record<string, unknown>
  values: Record<string, unknown>
  /** Top-level keys the person edited. */
  touched: ReadonlySet<string>
}

/** Where an unsaved draft waits while its form is off screen. */
interface KeptConfigDraft {
  read: () => DraftState | null
  write: (draft: DraftState | null) => void
}

function withValue(
  values: Record<string, unknown>,
  key: string,
  value: unknown
): Record<string, unknown> {
  const next = { ...values }
  if (value === undefined) delete next[key]
  else next[key] = value
  return next
}

/**
 * Move a draft onto new saved values: every key the person did not edit takes
 * the new saved value (a save landed, a field was reset, another window
 * changed the config); every edited key keeps the edit, and stops counting as
 * edited once the saved value caught up with it.
 */
function rebaseDraft(
  state: DraftState,
  base: Record<string, unknown>,
  baseKey: string
): DraftState {
  let values = { ...base }
  const touched = new Set<string>()
  for (const key of state.touched) {
    values = withValue(values, key, state.values[key])
    if (!sameValue(values[key], base[key])) touched.add(key)
  }
  return { baseKey, base, values, touched }
}

/**
 * Form state for a raw `configSchema`: parsing, default-seeding over the
 * persisted values, validation, and the dirty / reset pair Cancel needs.
 * `persisted` is the saved config; when it changes (a save landed, a field
 * was reset) the draft follows it for every field the person has not edited,
 * so a just-saved form is clean again and an edit in progress is kept.
 */
export function useConfigSchemaForm(
  rawSchema: unknown,
  persisted: Record<string, unknown> | undefined,
  keptDraft?: KeptConfigDraft
): ConfigSchemaFormState {
  const t = useTranslations("plugins.configForm")
  const schema = useMemo(() => parseSchema(rawSchema), [rawSchema])
  const baseline = useMemo(
    () => seedValues(schema.fields, persisted ?? {}),
    [schema.fields, persisted]
  )
  const baseKey = JSON.stringify(baseline)
  const [state, setState] = useState<DraftState>(
    () => keptDraft?.read() ?? { baseKey, base: baseline, values: baseline, touched: new Set() }
  )
  let draft = state
  if (state.baseKey !== baseKey) {
    draft = rebaseDraft(state, baseline, baseKey)
    setState(draft)
  }
  const { values, base } = draft

  const errors = useMemo(() => collectErrors(schema.fields, values, t), [schema.fields, values, t])
  const dirtyKeys = useMemo(
    () =>
      [...new Set([...Object.keys(values), ...Object.keys(base)])].filter(
        (key) => !sameValue(values[key], base[key])
      ),
    [values, base]
  )
  const dirty = dirtyKeys.length > 0
  useEffect(() => keptDraft?.write(dirty ? draft : null), [keptDraft, draft, dirty])
  const setField = useCallback(
    (key: string, value: unknown) =>
      setState((previous) => ({
        ...previous,
        values: { ...previous.values, [key]: value },
        touched: new Set(previous.touched).add(key),
      })),
    []
  )
  const reset = useCallback(
    () => setState((previous) => ({ ...previous, values: previous.base, touched: new Set() })),
    []
  )
  const replaceValues = useCallback(
    (next: Record<string, unknown>) =>
      setState((previous) => ({
        ...previous,
        values: next,
        touched: new Set(
          [...new Set([...Object.keys(next), ...Object.keys(previous.base)])].filter(
            (key) => !sameValue(next[key], previous.base[key])
          )
        ),
      })),
    []
  )
  const discardField = useCallback(
    (key: string) =>
      setState((previous) => {
        const touched = new Set(previous.touched)
        touched.delete(key)
        return { ...previous, values: withValue(previous.values, key, previous.base[key]), touched }
      }),
    []
  )
  const markSaved = useCallback(
    (submitted: Record<string, unknown>, savedConfig: Record<string, unknown>) =>
      setState((previous) => {
        const base = seedValues(schema.fields, savedConfig)
        const editedSince = new Set(
          [...previous.touched].filter((key) => !sameValue(previous.values[key], submitted[key]))
        )
        return rebaseDraft({ ...previous, touched: editedSince }, base, JSON.stringify(base))
      }),
    [schema.fields]
  )
  return {
    schema,
    values,
    setField,
    errors,
    hasErrors: Object.keys(errors).length > 0,
    dirty,
    dirtyKeys,
    reset,
    replaceValues,
    discardField,
    markSaved,
  }
}

/**
 * The field list for a parsed schema. `idPrefix` keeps input ids unique when
 * two forms can be on screen at once (the detail pane behind a pre-install
 * dialog, say). `omitKeys` leaves top-level fields to another surface (the
 * settings form's credentials card); `renderFieldMeta` adds a top-level
 * field's markers and actions to its label row.
 */
export function ConfigSchemaFields({
  fields,
  values,
  errors,
  onChange,
  idPrefix = "plugin-config",
  omitKeys,
  renderFieldMeta,
}: {
  fields: Record<string, SchemaField>
  values: Record<string, unknown>
  errors: Record<string, string>
  onChange: (key: string, value: unknown) => void
  idPrefix?: string
  omitKeys?: readonly string[]
  renderFieldMeta?: (key: string, field: SchemaField) => ReactNode
}) {
  return (
    <div className="space-y-4">
      {orderedFieldEntries(fields)
        .filter(([key]) => !omitKeys?.includes(key))
        .map(([key, field]) => (
          <FieldRow
            key={key}
            fieldKey={key}
            fieldPath={key}
            field={field}
            value={values[key] ?? field.default ?? ""}
            errors={errors}
            idPrefix={idPrefix}
            meta={renderFieldMeta?.(key, field)}
            onChange={(v) => onChange(key, v)}
          />
        ))}
    </div>
  )
}

export function PluginConfigFormContent({
  pluginId,
  onClose,
}: {
  pluginId: string
  onClose: () => void
}) {
  const t = useTranslations("plugins.configForm")
  // `usePluginRow` tells "the live query has not answered yet" apart from
  // "there is no such row"; a bare `useLiveQuery` reads `undefined` for both,
  // which left an uninstalled plugin's form on "Loading…" forever.
  const rowState = usePluginRow(pluginId)

  if (rowState.state === "loading") {
    return (
      <p
        className="text-sm text-muted-foreground"
        role="status"
        data-testid="plugin-config-loading"
      >
        {t("loading")}
      </p>
    )
  }

  if (rowState.state === "not-found") {
    return <PluginDetailNone message={t("notFound")} testId="plugin-config-not-found" />
  }

  return (
    <PluginConfigFormBody
      key={pluginId}
      pluginId={pluginId}
      plugin={rowState.row}
      onClose={onClose}
    />
  )
}

/** The variant a stored `__variant` names, by its stable key. */
function findVariant(variants: readonly OneOfVariant[], stored: unknown): OneOfVariant | undefined {
  if (typeof stored !== "string") return undefined
  return variants.find((variant) => variant.key === stored)
}

function seedValues(
  fields: Record<string, SchemaField>,
  persisted: Record<string, unknown>
): Record<string, unknown> {
  const seed: Record<string, unknown> = {}
  for (const [key, field] of Object.entries(fields)) {
    if (key in persisted) {
      // Recursively merge nested objects so adding a new manifest field
      // doesn't wipe out unrelated user values.
      if (field.type === "object" && field.children) {
        seed[key] = seedValues(field.children, (persisted[key] as Record<string, unknown>) ?? {})
      } else {
        seed[key] = persisted[key]
      }
    } else if (field.type === "object" && field.children) {
      seed[key] = seedValues(field.children, {})
    } else if (field.type === "objectArray") {
      seed[key] = Array.isArray(field.default) ? field.default : []
    } else if (field.default !== undefined) {
      seed[key] = field.default
    }
  }
  return seed
}

/**
 * Form body for a plugin's `manifest.configSchema`.
 *
 * Rendered inline inside the right-pane detail's Configure section
 * (`components/plugins/detail/plugin-detail-configure.tsx`). `onClose` is
 * wired as a "save completed" callback (there is no host to close).
 */
export function PluginConfigFormBody(props: {
  pluginId: string
  plugin: PluginRow
  onClose: () => void
}) {
  // A plugin may ship its own React settings UI via `manifest.configComponent`
  // (ADR-0026 §3 §B). When declared, render it instead of the generic
  // schema-driven form; the custom component owns its own save UI. A failed
  // import or a render crash falls back to the schema form (see
  // `CustomConfigBody`).
  const custom = (props.plugin.manifest as { configComponent?: { entry: string; export: string } })
    ?.configComponent
  // On a device that mirrors a host nothing can be saved, which only the
  // schema form knows how to show.
  if (custom && !isMirroredPluginClient()) {
    return <CustomConfigBody {...props} />
  }
  return <SchemaConfigBody {...props} />
}

function SchemaConfigBody({
  pluginId,
  plugin,
  onClose,
}: {
  pluginId: string
  plugin: PluginRow
  onClose: () => void
}) {
  const t = useTranslations("plugins.configForm")
  const tDetail = useTranslations("plugins.detail")
  const locale = useLocale()
  // Plugin-authored labels resolve through the manifest's own locale bundle
  // (`titleKey`, `descriptionKey`, `enumItemLabelKeys`, …), falling back to
  // the literal text, before the schema is parsed into fields.
  const { configSchema: rawConfigSchema, i18n: manifestI18n } = (plugin.manifest ?? {}) as {
    configSchema?: Record<string, unknown>
    i18n?: PluginManifest["i18n"]
  }
  const localizedSchema = useMemo(
    () => localizeConfigSchema(rawConfigSchema, manifestI18n, locale),
    [rawConfigSchema, manifestI18n, locale]
  )
  const schema = useMemo(() => parseSchema(localizedSchema), [localizedSchema])

  if (schema.unknown || Object.keys(schema.fields).length === 0) {
    // A plugin with no parseable schema has nothing to edit. It used to get a
    // header, a read-only `{}` in a code block, and a Close button, which reads
    // as a settings editor that refuses to work. Say the truth instead: there
    // are no settings. The raw block is kept ONLY when the plugin actually
    // carries persisted config, because then there is something to look at.
    const persisted = plugin.config ?? {}
    const hasPersisted = Object.keys(persisted).length > 0
    if (!hasPersisted) {
      return <PluginDetailNone message={tDetail("noConfigSchema")} testId="plugin-config-none" />
    }
    return (
      <PluginDetailGroup title={t("noSchema")} testId="plugin-config-raw">
        <Surface
          asChild
          layer="base"
          radius="control"
          className="max-h-[40vh] min-w-0 overflow-auto border p-2 font-mono text-[11px]"
        >
          <pre>{JSON.stringify(persisted, null, 2)}</pre>
        </Surface>
      </PluginDetailGroup>
    )
  }

  return (
    <ScopedConfigEditor
      pluginId={pluginId}
      plugin={plugin}
      localizedSchema={localizedSchema}
      onClose={onClose}
    />
  )
}

/** The secret fields of `scopes`' global config, for a workspace draft. */
/** The config a scope's draft starts from, or null when the scope has none. */
function savedConfigFor(
  scope: PluginConfigScope,
  scopes: PluginConfigScopes
): Record<string, unknown> | null {
  if (scope === "global") return scopes.global.config
  const workspace = scopes.workspace
  const bound = isBoundWorkspaceScope(workspace) ? workspace : null
  return bound?.member ? { ...bound.config, ...pickSecrets(scopes) } : null
}

function pickSecrets(scopes: PluginConfigScopes): Record<string, unknown> {
  const global = scopes.global.config
  return Object.fromEntries(
    scopes.secretFields.filter((key) => Object.hasOwn(global, key)).map((key) => [key, global[key]])
  )
}

interface ToolbarState {
  scopeLocked: boolean
  formLocked: boolean
  viewDisabled: boolean
}

/** The config a scope's form edits: the global one, or the shown cogset's. */
function targetFor(scope: PluginConfigScope, scopes: PluginConfigScopes): PluginConfigTarget {
  const workspace = scopes.workspace
  return scope === "workspace" && isBoundWorkspaceScope(workspace)
    ? { scope: "workspace", cogsetId: workspace.cogsetId }
    : scope
}

/** Stable identity of a target: one unsaved draft belongs to each. */
function targetKey(target: PluginConfigTarget): string {
  return typeof target === "string" ? target : `workspace:${target.cogsetId}`
}

/**
 * The scope and view switches over one draft per target. Loads both scopes,
 * says what the chosen one means, and mounts a draft of its own for the global
 * config and for each cogset: when the active workspace changes under an open
 * form, the edit stays with the cogset it was made for and is back when that
 * workspace is. A workspace scope that cannot be edited (no workspace, no
 * cogset, not a member) gets the explanation and no form.
 */
function ScopedConfigEditor({
  pluginId,
  plugin,
  localizedSchema,
  onClose,
}: {
  pluginId: string
  plugin: PluginRow
  localizedSchema: unknown
  onClose: () => void
}) {
  const t = useTranslations("plugins.configForm")
  const errorText = usePluginSettingsErrorText()
  const config = usePluginConfigScopes(pluginId)
  const { cogsets } = useCogsets()
  const [scope, setScope] = useState<PluginConfigScope>("global")
  const [view, setView] = useState<PluginConfigView>("form")
  const [keptDrafts] = useState(() => {
    const drafts = new Map<string, DraftState>()
    const slots = new Map<string, KeptConfigDraft>()
    return (key: string): KeptConfigDraft => {
      const slot = slots.get(key) ?? {
        read: () => drafts.get(key) ?? null,
        write: (draft) => {
          if (draft) drafts.set(key, draft)
          else drafts.delete(key)
        },
      }
      slots.set(key, slot)
      return slot
    }
  })

  if (config.loading) {
    return (
      <p
        className="text-sm text-muted-foreground"
        role="status"
        data-testid="plugin-config-loading"
      >
        {t("loading")}
      </p>
    )
  }
  if (!config.scopes) {
    return (
      <div className="space-y-2" role="alert" data-testid="plugin-config-load-failed">
        <p className="text-xs text-destructive">
          {t("loadFailed")} {errorText(config.error)}
        </p>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="pointer-coarse:h-10"
          onClick={() => void config.refresh()}
        >
          {t("retry")}
        </Button>
      </div>
    )
  }

  const scopes = config.scopes
  const workspace = scopes.workspace
  const bound = isBoundWorkspaceScope(workspace) ? workspace : null
  const writesThroughId = scopes.global.writesThroughTo
  const writesThroughTo = writesThroughId
    ? (cogsets.find((cogset) => cogset.id === writesThroughId)?.name ?? writesThroughId)
    : null
  const saved = savedConfigFor(scope, scopes)

  const toolbar = ({ scopeLocked, formLocked, viewDisabled }: ToolbarState) => (
    <>
      <PluginConfigScopeBar
        scope={scope}
        onScopeChange={setScope}
        view={view}
        onViewChange={setView}
        workspace={workspace}
        scopeLocked={scopeLocked}
        formLocked={formLocked}
        viewDisabled={viewDisabled}
      />
      <PluginConfigScopeNotice
        scope={scope}
        workspace={workspace}
        writesThroughTo={writesThroughTo}
        globalEditable={scopes.global.editable}
      />
    </>
  )

  if (!saved) {
    return (
      <div className="space-y-3" data-testid="plugin-config-scoped">
        {toolbar({ scopeLocked: false, formLocked: false, viewDisabled: true })}
      </div>
    )
  }

  const target = targetFor(scope, scopes)
  const draftKey = targetKey(target)
  return (
    <ConfigDraftEditor
      // One draft per target: an edit never leaks from one to the other.
      key={draftKey}
      target={target}
      keptDraft={keptDrafts(draftKey)}
      pluginId={pluginId}
      plugin={plugin}
      localizedSchema={localizedSchema}
      scope={scope}
      saved={saved}
      scopes={scopes}
      readOnly={scope === "global" ? !scopes.global.editable : bound?.editable === false}
      writesThroughTo={writesThroughTo}
      view={view}
      config={config}
      toolbar={toolbar}
      onClose={onClose}
    />
  )
}

function ConfigDraftEditor({
  target,
  keptDraft,
  pluginId,
  plugin,
  localizedSchema,
  scope,
  saved,
  scopes,
  readOnly,
  writesThroughTo,
  view,
  config,
  toolbar,
  onClose,
}: {
  /** What this draft edits; every write names it. */
  target: PluginConfigTarget
  keptDraft: KeptConfigDraft
  pluginId: string
  plugin: PluginRow
  localizedSchema: unknown
  scope: PluginConfigScope
  saved: Record<string, unknown>
  scopes: PluginConfigScopes
  readOnly: boolean
  writesThroughTo: string | null
  view: PluginConfigView
  config: ReturnType<typeof usePluginConfigScopes>
  toolbar: (state: ToolbarState) => ReactNode
  onClose: () => void
}) {
  const t = useTranslations("plugins.configForm")
  const errorText = usePluginSettingsErrorText()
  const { name: displayName } = useLocalizedPluginText(plugin)
  const manifest = plugin.manifest as unknown as PluginManifest
  const form = useConfigSchemaForm(localizedSchema, saved, keptDraft)
  const { schema, values } = form
  const [jsonValid, setJsonValid] = useState(true)
  // Bumped by Discard so a JSON text that does not parse is dropped too.
  const [jsonRevision, setJsonRevision] = useState(0)
  const [resettingKey, setResettingKey] = useState<string | null>(null)
  const [approvingPath, setApprovingPath] = useState<string | null>(null)

  const secretKeys = scopes.secretFields
  const secretFields = orderedFieldEntries(schema.fields)
    .filter(([key]) => secretKeys.includes(key))
    .map(([key, field]) => ({ key, field }))
  const schemaErrors = useMemo(
    () => collectSchemaErrors(manifest.configSchema, values, t as ConfigFormTranslate),
    [manifest.configSchema, values, t]
  )
  const errors = { ...schemaErrors, ...form.errors }
  const hasErrors = Object.keys(errors).length > 0
  const fieldTitle = (key: string) => {
    const title = schema.fields[key]?.raw.title
    return typeof title === "string" ? title : key
  }

  const handleSave = async () => {
    if (hasErrors || !jsonValid || readOnly) return
    try {
      const submitted = values
      const next = await config.save(target, submitted)
      // The workspace may have moved on while the save ran; what came back is
      // then another cogset's config, and this draft is simply done.
      const nextSaved =
        targetKey(targetFor(scope, next)) === targetKey(target) ? savedConfigFor(scope, next) : null
      if (nextSaved) form.markSaved(submitted, nextSaved)
      else keptDraft.write(null)
      const recordedOn = scope === "global" && next.global.writesThroughTo ? writesThroughTo : null
      toast.success(
        t("saved", { name: displayName }),
        recordedOn ? { description: t("savedWriteThrough", { name: recordedOn }) } : undefined
      )
      onClose()
    } catch (error) {
      toast.error(t("saveFailed", { name: displayName }), { description: errorText(error) })
    }
  }

  const handleDiscard = () => {
    form.reset()
    setJsonRevision((revision) => revision + 1)
  }

  const handleReset = async (key: string) => {
    setResettingKey(key)
    try {
      await config.resetField(target, key)
      form.discardField(key)
      toast.success(t("fieldReset", { field: fieldTitle(key) }))
    } catch (error) {
      toast.error(t("fieldResetFailed", { field: fieldTitle(key) }), {
        description: errorText(error),
      })
    } finally {
      setResettingKey(null)
    }
  }

  const envContext: ConfigEnvReferenceContextValue = {
    pluginId,
    saved,
    approvingPath,
    canApprove: !readOnly && scopes.environmentReferences,
    approve: async (path) => {
      // A credential lives in the global config whichever scope is on screen.
      const owner = path.length === 1 && secretKeys.includes(path[0]) ? "global" : target
      setApprovingPath(path.join("."))
      try {
        await config.approveEnvReference(owner, path)
        toast.success(t("env.approved"))
      } catch (error) {
        toast.error(t("env.approveFailed"), { description: errorText(error) })
      } finally {
        setApprovingPath(null)
      }
    },
  }

  const renderFieldMeta = (key: string) => {
    const fallback = getManifestConfigDefaultAt(manifest, [key])
    const modified = fallback.found
      ? saved[key] !== undefined && !sameValue(saved[key], fallback.value)
      : saved[key] !== undefined
    const edited = form.dirtyKeys.includes(key)
    if (!modified && !edited) return null
    return (
      <span className="flex items-center gap-1.5">
        {edited ? <UnsavedMarker /> : null}
        {modified ? (
          <>
            <span
              className="rounded-sm bg-muted px-1 text-[10px] text-muted-foreground"
              data-testid={`config-field-modified-${key}`}
            >
              {t("modified")}
            </span>
            {!readOnly ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-6 gap-1 px-1.5 text-[11px] pointer-coarse:h-10"
                disabled={resettingKey !== null || config.saving}
                onClick={() => void handleReset(key)}
                aria-label={t("resetFieldAria", { field: fieldTitle(key) })}
                data-testid={`config-field-reset-${key}`}
              >
                <RotateCcwIcon className="size-3" aria-hidden="true" />
                {t("resetField")}
              </Button>
            ) : null}
          </>
        ) : null}
      </span>
    )
  }

  const issues = Object.entries(errors).map(([path, message]) => ({ path, message }))
  const showBar = form.dirty || !jsonValid
  const scopeLabel = scope === "global" ? t("scope.global") : t("scope.workspace")

  return (
    <ConfigEnvReferenceContext.Provider value={envContext}>
      <div className="space-y-4" data-testid="plugin-config-scoped" data-scope={scope}>
        <div className="space-y-2">
          {toolbar({
            scopeLocked: form.dirty || !jsonValid,
            formLocked: !jsonValid,
            viewDisabled: false,
          })}
        </div>

        <PluginConfigCredentials
          pluginId={pluginId}
          fields={secretFields}
          values={values}
          saved={saved}
          errors={errors}
          dirtyKeys={form.dirtyKeys}
          onChange={form.setField}
          secretStorage={scopes.secretStorage}
          environmentReferences={scopes.environmentReferences}
          testDeclared={Boolean(manifest.configTest)}
          readOnly={readOnly}
          onReset={(key) => void handleReset(key)}
          resettingKey={resettingKey}
          idPrefix={`plugin-config-${scope}`}
        />

        {view === "json" ? (
          <PluginConfigJsonEditor
            key={jsonRevision}
            values={values}
            secretKeys={secretKeys}
            schemaKeys={Object.keys(schema.fields)}
            onChange={form.replaceValues}
            issues={issues.filter((issue) => !secretKeys.includes(issue.path))}
            onValidityChange={setJsonValid}
            readOnly={readOnly}
          />
        ) : (
          // A read-only scope (a cogset this device mirrors) shows its values
          // with every control disabled at once.
          <fieldset disabled={readOnly} className="min-w-0" data-testid="plugin-config-fields">
            <ConfigSchemaFields
              fields={schema.fields}
              values={values}
              errors={errors}
              onChange={form.setField}
              idPrefix={`plugin-config-${scope}`}
              omitKeys={secretKeys}
              renderFieldMeta={renderFieldMeta}
            />
          </fieldset>
        )}

        {showBar ? (
          <FormFooter>
            <span className="mr-auto flex min-w-0 items-center gap-1.5 text-xs">
              <span className="size-1.5 shrink-0 rounded-full bg-warning" aria-hidden="true" />
              <span className="min-w-0 truncate" data-testid="plugin-config-dirty-count">
                {t("unsavedCount", { count: form.dirtyKeys.length, scope: scopeLabel })}
              </span>
            </span>
            <Button
              variant="outline"
              size="sm"
              className="pointer-coarse:h-10"
              onClick={handleDiscard}
              disabled={config.saving}
              data-testid="plugin-config-cancel"
            >
              {t("discard")}
            </Button>
            <Button
              size="sm"
              className="pointer-coarse:h-10"
              onClick={() => void handleSave()}
              disabled={config.saving || hasErrors || !jsonValid || readOnly || !form.dirty}
              data-testid="plugin-config-save"
            >
              {config.saving ? t("saving") : t("save")}
            </Button>
          </FormFooter>
        ) : null}
      </div>
    </ConfigEnvReferenceContext.Provider>
  )
}

/** The dot beside a field whose value is edited and not saved yet. */
function UnsavedMarker() {
  const t = useTranslations("plugins.configForm")
  return (
    <span className="inline-flex shrink-0 items-center" title={t("unsavedField")}>
      <span className="size-1.5 rounded-full bg-warning" aria-hidden="true" />
      <span className="sr-only">{t("unsavedField")}</span>
    </span>
  )
}

type CustomLoadState =
  { status: "loading" } | { status: "ready"; Component: ConfigComponent } | { status: "fallback" }

/**
 * Renders a plugin's `manifest.configComponent` (ADR-0026 §3 §B).
 *
 * The component is resolved lazily through the plugin manager's proven
 * 3-strategy importer (`importPluginEntry`) — the same resolver the
 * module-bridge loop uses — so Tauri asset-protocol paths load correctly.
 * The bridge caches the resolved component per pluginId.
 *
 * States: `loading` → header + spinner text; `ready` → header + the custom
 * component wrapped in the shared `PluginSurface` (a render crash
 * records a `plugin.silent-failure` diagnostic and collapses to nothing,
 * never taking down the panel); `fallback` → the generic `SchemaConfigBody`
 * (load returned null: no component, or the import errored).
 *
 * The component edits the global config: it saves through
 * `savePluginConfig(id, "global", …)` like the schema form, so its values are
 * validated, its secrets go to the keychain and its `$ENV:` references are
 * recorded as the person's.
 */
function CustomConfigBody({
  pluginId,
  plugin,
  onClose,
}: {
  pluginId: string
  plugin: PluginRow
  onClose: () => void
}) {
  const t = useTranslations("plugins.configForm")
  const errorText = usePluginSettingsErrorText()
  const { name: displayName } = useLocalizedPluginText(plugin)
  const [state, setState] = useState<CustomLoadState>({ status: "loading" })

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const { getPluginManager } = await import("@/lib/plugin/core/manager")
        const manager = getPluginManager()
        const Component = await loadConfigComponent(
          plugin.manifest as unknown as PluginManifest,
          plugin.path ?? "",
          { importer: (entry) => manager.importPluginEntry(entry, pluginId) }
        )
        if (cancelled) return
        setState(Component ? { status: "ready", Component } : { status: "fallback" })
      } catch {
        if (!cancelled) setState({ status: "fallback" })
      }
    })()
    return () => {
      cancelled = true
    }
  }, [pluginId, plugin])

  const handleSave = useCallback(
    async (next: Record<string, unknown>) => {
      try {
        await savePluginConfig(pluginId, "global", next)
      } catch (error) {
        toast.error(t("saveFailed", { name: displayName }), { description: errorText(error) })
        // The plugin's own settings UI awaited this; let it see the failure.
        throw error
      }
      toast.success(t("saved", { name: displayName }))
      onClose()
    },
    [pluginId, onClose, t, displayName, errorText]
  )

  if (state.status === "fallback") {
    return <SchemaConfigBody pluginId={pluginId} plugin={plugin} onClose={onClose} />
  }

  if (state.status === "loading") {
    return (
      <>
        <FormHeader description={t("description")} />
        <p className="text-sm text-muted-foreground" role="status">
          {t("loadingComponent")}
        </p>
      </>
    )
  }

  const { Component } = state
  return (
    <>
      <FormHeader description={t("description")} />
      <PluginSurface
        pluginId={pluginId}
        surfaceId={`${pluginId}:configComponent`}
        formFactor="block"
      >
        <Component config={plugin.config ?? {}} onSave={handleSave} pluginId={pluginId} />
      </PluginSurface>
    </>
  )
}

interface HeaderProps {
  description: string
}

/**
 * The plugin's name and version are NOT repeated here: this form renders
 * inside the detail pane, whose header already opens with both.
 */
function FormHeader({ description }: HeaderProps) {
  return (
    <header className="pb-2 border-b">
      <p className="text-xs text-muted-foreground">{description}</p>
    </header>
  )
}

/**
 * The save bar. Sticky to the bottom of the nearest scroller: inline in the
 * detail pane that is the pane body, so the actions stay reachable at the end
 * of a long form. With no scrolling ancestor `sticky` behaves as static, so
 * the bar simply sits at the end of the form.
 */
function FormFooter({ children }: { children: ReactNode }) {
  return (
    <div
      className="sticky bottom-0 z-10 -mx-1 flex min-w-0 flex-wrap items-center justify-end gap-2 border-t bg-background/95 px-1 py-2 backdrop-blur supports-[backdrop-filter]:bg-background/80"
      data-testid="plugin-config-actions"
    >
      {children}
    </div>
  )
}

function FieldRow({
  fieldKey,
  fieldPath,
  field,
  value,
  errors,
  onChange,
  idPrefix = "plugin-config",
  meta,
}: {
  fieldKey: string
  fieldPath: string
  field: SchemaField
  value: unknown
  errors: Record<string, string>
  onChange: (v: unknown) => void
  idPrefix?: string
  /** Markers and actions on the label row (top-level fields of the settings form). */
  meta?: ReactNode
}) {
  const t = useTranslations("plugins.configForm")
  const id = `${idPrefix}-${fieldPath.replace(/[.[\]]/g, "_")}`
  const error = errors[fieldPath]
  const title = typeof field.raw.title === "string" ? field.raw.title : fieldKey
  const deprecation =
    typeof field.raw.deprecationMessage === "string" ? field.raw.deprecationMessage : undefined
  const descriptionId = field.description ? `${id}-description` : undefined
  const errorId = error ? `${id}-error` : undefined
  // The error and the description are tied to the input, so a screen reader
  // hears why a field is invalid when it lands on it rather than never.
  const a11y: FieldA11y = {
    "aria-invalid": error ? true : undefined,
    "aria-describedby": [errorId, descriptionId].filter(Boolean).join(" ") || undefined,
  }
  if (GROUP_TYPES.has(field.type)) {
    // A group has no single control for a `<label>` to point at, so it is a
    // fieldset named by its legend. Its children sit behind a left rule
    // (see `ObjectGroup` / `ObjectArray` / `OneOfGroup`) rather than in a box,
    // so three levels of nesting cost three small indents, not three frames.
    return (
      <fieldset
        className="min-w-0"
        aria-labelledby={`${id}-title`}
        aria-describedby={descriptionId}
        data-field-group={field.type}
      >
        <legend className="mb-1.5 flex w-full min-w-0 items-center gap-1.5 text-xs font-semibold text-muted-foreground">
          <span id={`${id}-title`} className="min-w-0 truncate">
            {title}
          </span>
          {meta ? <span className="ml-auto shrink-0">{meta}</span> : null}
        </legend>
        <div className="space-y-1.5">
          {field.description && (
            <p id={descriptionId} className="text-xs text-muted-foreground">
              {field.description}
            </p>
          )}
          {deprecation && (
            <p className="text-[10px] text-warning-ink">
              {t("deprecated")}: {deprecation}
            </p>
          )}
          {renderInput({ field, fieldPath, id, value, errors, onChange, t, a11y, idPrefix })}
          {error && (
            <p id={errorId} className="text-[10px] text-destructive">
              {error}
            </p>
          )}
        </div>
      </fieldset>
    )
  }
  return (
    <div className="space-y-1.5">
      <div className="flex min-w-0 items-center gap-1.5">
        <Label htmlFor={id} className="min-w-0 truncate text-xs font-medium">
          {title}
        </Label>
        {meta ? <span className="ml-auto shrink-0">{meta}</span> : null}
      </div>
      {field.description && (
        <p id={descriptionId} className="text-xs text-muted-foreground">
          {field.description}
        </p>
      )}
      {deprecation && (
        <p className="text-[10px] text-warning-ink">
          {t("deprecated")}: {deprecation}
        </p>
      )}
      {renderInput({ field, fieldPath, id, value, errors, onChange, t, a11y, idPrefix })}
      {error && (
        <p id={errorId} className="text-[10px] text-destructive">
          {error}
        </p>
      )}
    </div>
  )
}

/** Field types rendered as a fieldset of child fields rather than one control. */
const GROUP_TYPES: ReadonlySet<FieldType> = new Set<FieldType>(["object", "objectArray", "oneOf"])

interface FieldA11y {
  "aria-invalid"?: boolean
  "aria-describedby"?: string
}

interface RenderArgs {
  field: SchemaField
  fieldPath: string
  id: string
  value: unknown
  errors: Record<string, string>
  onChange: (v: unknown) => void
  t: ConfigFormTranslate
  a11y: FieldA11y
  idPrefix: string
}

/** The config path of a field outside any array item, or null inside one. */
function plainPath(fieldPath: string): string[] | null {
  return fieldPath.includes("[") ? null : fieldPath.split(".")
}

function renderInput(args: RenderArgs) {
  const { field, fieldPath, id, value, errors, onChange, t, a11y, idPrefix } = args
  switch (field.type) {
    case "string": {
      // `configSchema.properties[].secret` was validated in full
      // (`validation.ts`: string-only, no `default`, top-level only) and the
      // form had no branch for it, so a field a plugin declared as a secret
      // rendered as an ordinary text box: typed in the clear, shoulder-
      // surfable, and indistinguishable from a nickname. The settings form
      // edits secrets in its credentials card; this branch serves every other
      // host of the field list (the pre-install step).
      if (field.raw.secret === true) {
        return (
          <div className="space-y-1">
            <SecretInput
              id={id}
              value={typeof value === "string" ? value : ""}
              onChange={onChange}
              a11y={a11y}
            />
            <p className="text-xs text-muted-foreground">
              {getPluginSecretStorage() === "keychain"
                ? t("secretStorage.keychain")
                : t("secretStorage.config")}
            </p>
          </div>
        )
      }
      const long = typeof field.raw.format === "string" && field.raw.format === "textarea"
      const Comp = long ? Textarea : Input
      const path = plainPath(fieldPath)
      return (
        <>
          <Comp
            id={id}
            value={typeof value === "string" ? value : ""}
            onChange={(e) => onChange(e.target.value)}
            {...a11y}
          />
          {/* Any string may hold `$ENV:NAME`; within the settings form the
              line under it says whether it resolves. */}
          {path ? <PluginConfigEnvReferenceStatus path={path} value={value} /> : null}
        </>
      )
    }
    case "number":
      return (
        <Input
          id={id}
          type="number"
          inputMode="decimal"
          value={typeof value === "number" ? value : Number(value ?? 0)}
          onChange={(e) => onChange(Number(e.target.value))}
          {...a11y}
        />
      )
    case "boolean":
      return (
        <Switch id={id} checked={value === true} onCheckedChange={(v) => onChange(v === true)} />
      )
    case "enum":
      return (
        <Select value={typeof value === "string" ? value : ""} onValueChange={(v) => onChange(v)}>
          <SelectTrigger id={id} className="pointer-coarse:h-10" {...a11y}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {(field.enumValues ?? []).map((opt, i) => {
              const descs = field.raw.enumDescriptions
              const desc =
                Array.isArray(descs) && typeof descs[i] === "string"
                  ? (descs[i] as string)
                  : undefined
              // `enumItemLabels` (already localized via `enumItemLabelKeys`)
              // names the option; the raw value is the fallback.
              const labels = field.raw.enumItemLabels
              const label =
                Array.isArray(labels) && typeof labels[i] === "string" && labels[i]
                  ? (labels[i] as string)
                  : opt
              return (
                <SelectItem key={opt} value={opt}>
                  {desc ? (
                    <span className="flex flex-col">
                      <span>{label}</span>
                      <span className="text-[10px] text-muted-foreground">{desc}</span>
                    </span>
                  ) : (
                    label
                  )}
                </SelectItem>
              )
            })}
          </SelectContent>
        </Select>
      )
    case "array":
      return (
        <Textarea
          id={id}
          value={Array.isArray(value) ? value.join("\n") : ""}
          onChange={(e) =>
            onChange(
              e.target.value
                .split(/\r?\n/)
                .map((s) => s.trim())
                .filter(Boolean)
            )
          }
          placeholder={t("arrayPlaceholder")}
          {...a11y}
        />
      )
    case "object":
      return (
        <ObjectGroup
          field={field}
          fieldPath={fieldPath}
          value={(value as Record<string, unknown>) ?? {}}
          errors={errors}
          onChange={onChange}
          idPrefix={idPrefix}
        />
      )
    case "objectArray":
      return (
        <ObjectArray
          id={id}
          field={field}
          fieldPath={fieldPath}
          value={Array.isArray(value) ? (value as Record<string, unknown>[]) : []}
          errors={errors}
          onChange={onChange}
          t={t}
          idPrefix={idPrefix}
        />
      )
    case "oneOf":
      return (
        <OneOfGroup
          id={id}
          field={field}
          fieldPath={fieldPath}
          value={(value as Record<string, unknown>) ?? {}}
          errors={errors}
          onChange={onChange}
          t={t}
          idPrefix={idPrefix}
        />
      )
    default:
      return <p className="text-xs text-muted-foreground italic">{t("unsupportedField")}</p>
  }
}

function ObjectGroup({
  field,
  fieldPath,
  value,
  errors,
  onChange,
  idPrefix,
}: {
  field: SchemaField
  fieldPath: string
  value: Record<string, unknown>
  errors: Record<string, string>
  onChange: (v: unknown) => void
  idPrefix: string
}) {
  if (!field.children) return null
  return (
    <div className="space-y-3 border-l pl-3" data-slot="config-object-group">
      {orderedFieldEntries(field.children).map(([childKey, childField]) => (
        <FieldRow
          key={childKey}
          fieldKey={childKey}
          fieldPath={`${fieldPath}.${childKey}`}
          field={childField}
          value={value[childKey] ?? childField.default ?? ""}
          errors={errors}
          idPrefix={idPrefix}
          onChange={(v) => onChange({ ...value, [childKey]: v })}
        />
      ))}
    </div>
  )
}

function ObjectArray({
  id,
  field,
  fieldPath,
  value,
  errors,
  onChange,
  t,
  idPrefix,
}: {
  id: string
  field: SchemaField
  fieldPath: string
  value: Record<string, unknown>[]
  errors: Record<string, string>
  onChange: (v: unknown) => void
  t: ConfigFormTranslate
  idPrefix: string
}) {
  if (!field.children) return null
  const children = field.children
  const emptyRow = (): Record<string, unknown> => seedValues(children, {})
  return (
    <div className="space-y-2">
      {value.length === 0 ? (
        <p className="text-[11px] text-muted-foreground italic">{t("emptyArray")}</p>
      ) : (
        // Items share one left rule and are split by hairlines; each carries
        // a localized index so "Remove" says which item it removes.
        <ol className="divide-y border-l pl-3" data-slot="config-object-array">
          {value.map((row, idx) => {
            const itemLabelId = `${id}-item-${idx}`
            return (
              <li key={idx} className="py-3 first:pt-0 last:pb-0">
                <div role="group" aria-labelledby={itemLabelId} className="space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <span
                      id={itemLabelId}
                      className="text-[11px] font-medium text-muted-foreground"
                    >
                      {t("arrayItem", { index: idx + 1 })}
                    </span>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="pointer-coarse:h-10"
                      aria-label={t("arrayRemoveAria", { index: idx + 1 })}
                      onClick={() => {
                        const next = [...value]
                        next.splice(idx, 1)
                        onChange(next)
                      }}
                    >
                      {t("arrayRemove")}
                    </Button>
                  </div>
                  {orderedFieldEntries(children).map(([childKey, childField]) => (
                    <FieldRow
                      key={childKey}
                      fieldKey={childKey}
                      fieldPath={`${fieldPath}[${idx}].${childKey}`}
                      field={childField}
                      value={row[childKey] ?? childField.default ?? ""}
                      errors={errors}
                      idPrefix={idPrefix}
                      onChange={(v) => {
                        const next = [...value]
                        next[idx] = { ...row, [childKey]: v }
                        onChange(next)
                      }}
                    />
                  ))}
                </div>
              </li>
            )
          })}
        </ol>
      )}
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="pointer-coarse:h-10"
        onClick={() => onChange([...value, emptyRow()])}
      >
        {t("arrayAdd")}
      </Button>
    </div>
  )
}

function OneOfGroup({
  id,
  field,
  fieldPath,
  value,
  errors,
  onChange,
  t,
  idPrefix,
}: {
  id: string
  field: SchemaField
  fieldPath: string
  value: Record<string, unknown>
  errors: Record<string, string>
  onChange: (v: unknown) => void
  t: ConfigFormTranslate
  idPrefix: string
}) {
  const variants = field.variants ?? []
  const variantKey = findVariant(variants, value.__variant)?.key ?? variants[0]?.key
  if (!variantKey) return null
  const variant = variants.find((v) => v.key === variantKey) ?? variants[0]
  const selectId = `${id}-variant`
  const variantName = (v: OneOfVariant) => v.title ?? t("variantFallback", { index: v.index })
  return (
    <div className="space-y-3 border-l pl-3" data-slot="config-one-of">
      <div className="space-y-1">
        <Label htmlFor={selectId} className="text-[11px] font-medium text-muted-foreground">
          {t("oneOfVariant")}
        </Label>
        <Select
          value={variantKey}
          onValueChange={(nextVariant) =>
            onChange({
              ...seedValues(variants.find((v) => v.key === nextVariant)?.fields ?? {}, {}),
              __variant: nextVariant,
            })
          }
        >
          <SelectTrigger id={selectId} className="pointer-coarse:h-10">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {variants.map((v) => (
              <SelectItem key={v.key} value={v.key}>
                {variantName(v)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {orderedFieldEntries(variant.fields).map(([childKey, childField]) => (
        <FieldRow
          key={childKey}
          fieldKey={childKey}
          fieldPath={`${fieldPath}.${childKey}`}
          field={childField}
          value={value[childKey] ?? childField.default ?? ""}
          errors={errors}
          idPrefix={idPrefix}
          onChange={(v) => onChange({ ...value, __variant: variantKey, [childKey]: v })}
        />
      ))}
    </div>
  )
}
