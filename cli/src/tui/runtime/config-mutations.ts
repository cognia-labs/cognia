/**
 * Canonical config-patch + disk-persistence + invalidation helpers shared by
 * the settings panel ({@link ../components/App.tsx}) and slash-command effect
 * interpreter ({@link ../components/app/use-apply-effect.ts}).
 *
 * Keeping the patch shape, persistence call, and SendOptions invalidation bit
 * in one place prevents `/theme`, `/output-style`, `/statusbar`, `/mascot`,
 * `/sandbox`, `/route auto`, `/settings <field>`, and the interactive settings
 * panel from drifting apart. Every persistence call is injectable for pure
 * unit tests.
 */
import type { BuiltinToolsConfig } from "@cognia/agent-config-types"

import {
  setAutosuggestConfig,
  setBooleanFlag,
  setBuiltinHookOverride,
  setBuiltinTools,
  setClipboardConfig,
  setConfigValue,
  setGitWorkflowConfig,
  setLoggingConfig,
  setMascotConfig,
  setNumberConfig,
  setRenderConfig,
  setSandboxConfig,
  setStatusBarConfig,
  setStringArrayConfig,
  type ArrayConfigKey,
  type BooleanFlagKey,
  type NumberConfigKey,
} from "../../config/mutate"
import type {
  AutosuggestConfig,
  CliLoggingConfig,
  CliSandboxConfig,
  ClipboardConfig,
  GitWorkflowConfig,
  MascotConfig,
  MascotStyle,
  OutputStyle,
  RenderConfig,
  ResolvedConfig,
  StatusBarConfig,
  StatusTheme,
} from "../../config/schema"
import { SETTINGS_FORM_FIELDS } from "../commands/registry"
import { NUMERIC_RENDER_KEYS, type SettingsApplyTarget } from "./settings-sections"

/** Default sandbox configuration used when `config.sandbox` is absent. */
export const DEFAULT_SANDBOX_CONFIG: CliSandboxConfig = {
  enabled: true,
  tier: "os",
  policy: { network: "off" },
}

export interface ConfigMutationResult {
  /** Shallow patch ready for `SET_CONFIG_PATCH` (nested objects pre-merged). */
  patch: Partial<ResolvedConfig>
  /** Whether the agent session's cached SendOptions must be invalidated. */
  invalidate: boolean
  /** Whether the mutation was successfully written to disk. */
  persisted: boolean
}

export type SandboxPersistFn = (home: string, patch: Partial<CliSandboxConfig>) => unknown

export interface ConfigMutationPersistFns {
  setConfigValue?: (home: string, key: string, value: string) => unknown
  setStatusBarConfig?: (home: string, patch: StatusBarConfig) => unknown
  setMascotConfig?: (home: string, patch: MascotConfig) => unknown
  setBooleanFlag?: (home: string, key: BooleanFlagKey, value: boolean) => unknown
  setNumberConfig?: (home: string, key: NumberConfigKey, value: number) => unknown
  setClipboardConfig?: (home: string, patch: ClipboardConfig) => unknown
  setBuiltinTools?: (home: string, patch: Partial<BuiltinToolsConfig>) => unknown
  setGitWorkflowConfig?: (home: string, patch: GitWorkflowConfig) => unknown
  setLoggingConfig?: (home: string, patch: CliLoggingConfig) => unknown
  setBuiltinHookOverride?: (home: string, id: string, enabled: boolean) => unknown
  setRenderConfig?: (home: string, patch: RenderConfig) => unknown
  setAutosuggestConfig?: (home: string, patch: Partial<AutosuggestConfig>) => unknown
  setSandboxConfig?: SandboxPersistFn | null
  setStringArrayConfig?: (home: string, key: ArrayConfigKey, values: string[]) => unknown
}

export type SettingsFormFieldName = (typeof SETTINGS_FORM_FIELDS)[number]

/** True when `field` is one of the canonical `/settings <field> <value>` form fields. */
export function isSettingsFormField(field: string): field is SettingsFormFieldName {
  return (SETTINGS_FORM_FIELDS as readonly string[]).includes(field)
}

function tryPersist(fn: () => unknown): boolean {
  try {
    return fn() !== false
  } catch {
    return false
  }
}

/** Merge + persist a `statusBar` patch (display-only, no SendOptions invalidation). */
export function applyStatusBarPatch(
  home: string,
  config: ResolvedConfig,
  statusBarPatch: StatusBarConfig,
  persistFn: (home: string, patch: StatusBarConfig) => unknown = setStatusBarConfig
): ConfigMutationResult {
  const patch: Partial<ResolvedConfig> = {
    statusBar: { ...config.statusBar, ...statusBarPatch },
  }
  const persisted = tryPersist(() => persistFn(home, statusBarPatch))
  return { patch, invalidate: false, persisted }
}

/** Merge + persist a `mascot` patch (display-only, no SendOptions invalidation). */
export function applyMascotPatch(
  home: string,
  config: ResolvedConfig,
  mascotPatch: MascotConfig,
  persistFn: (home: string, patch: MascotConfig) => unknown = setMascotConfig
): ConfigMutationResult {
  const patch: Partial<ResolvedConfig> = {
    mascot: { ...config.mascot, ...mascotPatch },
  }
  const persisted = tryPersist(() => persistFn(home, mascotPatch))
  return { patch, invalidate: false, persisted }
}

/**
 * Toggle `sandbox.enabled` against `config.sandbox` (defaulting to
 * {@link DEFAULT_SANDBOX_CONFIG}). Pass `persistFn = null` for a session-only
 * toggle (`/sandbox on|off`), or omit it to persist via `setSandboxConfig`.
 */
export function applySandboxToggle(
  home: string,
  config: ResolvedConfig,
  enabled: boolean,
  persistFn: SandboxPersistFn | null = setSandboxConfig
): ConfigMutationResult {
  const curSandbox = config.sandbox ?? DEFAULT_SANDBOX_CONFIG
  const nextSandbox: CliSandboxConfig = { ...curSandbox, enabled }
  const persisted = persistFn === null ? false : tryPersist(() => persistFn(home, { enabled }))
  return {
    patch: { sandbox: nextSandbox },
    invalidate: true,
    persisted,
  }
}

/**
 * Apply one of the `/settings <field> <value>` single-field form updates
 * enumerated by {@link SETTINGS_FORM_FIELDS}.
 */
export function applySettingsFieldUpdate(
  home: string,
  config: ResolvedConfig,
  field: string,
  value: string,
  persistFns: Pick<
    ConfigMutationPersistFns,
    "setConfigValue" | "setStringArrayConfig" | "setGitWorkflowConfig"
  > = {}
): ConfigMutationResult {
  if (!isSettingsFormField(field)) {
    return { patch: {}, invalidate: false, persisted: true }
  }
  const writeScalar = persistFns.setConfigValue ?? setConfigValue
  const writeArray = persistFns.setStringArrayConfig ?? setStringArrayConfig
  const writeGit = persistFns.setGitWorkflowConfig ?? setGitWorkflowConfig

  switch (field) {
    case "systemPrompt": {
      const patch: Partial<ResolvedConfig> = { systemPrompt: value || undefined }
      const persisted = tryPersist(() => writeScalar(home, "systemPrompt", value))
      return { patch, invalidate: true, persisted }
    }
    case "skillDirs":
    case "allowedTools":
    case "disabledTools": {
      const arr = value.split(/\s+/).filter(Boolean)
      const patch = { [field]: arr.length ? arr : undefined } as Partial<ResolvedConfig>
      const persisted = tryPersist(() => writeArray(home, field, arr))
      return { patch, invalidate: true, persisted }
    }
    case "gitProtectedBranches": {
      // Empty clears the key → the resolver's master/main default.
      const arr = value.split(/\s+/).filter(Boolean)
      const gitPatch: GitWorkflowConfig = { protectedBranches: arr.length ? arr : undefined }
      const patch: Partial<ResolvedConfig> = { git: { ...config.git, ...gitPatch } }
      const persisted = tryPersist(() => writeGit(home, gitPatch))
      return { patch, invalidate: true, persisted }
    }
    case "gitBaseBranch": {
      // Empty clears the override → /pr auto-detects main → master.
      const branch = value.trim()
      const gitPatch: GitWorkflowConfig = { baseBranch: branch || undefined }
      const patch: Partial<ResolvedConfig> = { git: { ...config.git, ...gitPatch } }
      const persisted = tryPersist(() => writeGit(home, gitPatch))
      return { patch, invalidate: true, persisted }
    }
    default: {
      const _exhaustive: never = field
      return _exhaustive
    }
  }
}

/**
 * Compute the live config patch, persist it to `config.json`, and report
 * whether the change requires invalidating cached SendOptions for any
 * {@link SettingsApplyTarget}.
 */
export function applyConfigFieldMutation(
  home: string,
  config: ResolvedConfig,
  target: SettingsApplyTarget,
  value: string | boolean,
  persistFns: ConfigMutationPersistFns = {}
): ConfigMutationResult {
  const writeScalar = persistFns.setConfigValue ?? setConfigValue
  const writeFlag = persistFns.setBooleanFlag ?? setBooleanFlag
  const writeNumber = persistFns.setNumberConfig ?? setNumberConfig
  const writeClipboard = persistFns.setClipboardConfig ?? setClipboardConfig
  const writeBuiltinTools = persistFns.setBuiltinTools ?? setBuiltinTools
  const writeGit = persistFns.setGitWorkflowConfig ?? setGitWorkflowConfig
  const writeLogging = persistFns.setLoggingConfig ?? setLoggingConfig
  const writeHook = persistFns.setBuiltinHookOverride ?? setBuiltinHookOverride
  const writeRender = persistFns.setRenderConfig ?? setRenderConfig
  const writeAutosuggest = persistFns.setAutosuggestConfig ?? setAutosuggestConfig

  switch (target.kind) {
    case "theme": {
      const theme = String(value)
      const persisted = tryPersist(() => writeScalar(home, "theme", theme))
      return { patch: { theme }, invalidate: false, persisted }
    }
    case "outputStyle": {
      const style = value as OutputStyle
      const persisted = tryPersist(() => writeScalar(home, "outputStyle", String(value)))
      return { patch: { outputStyle: style }, invalidate: true, persisted }
    }
    case "statusTheme":
      return applyStatusBarPatch(
        home,
        config,
        { theme: value as StatusTheme },
        persistFns.setStatusBarConfig
      )
    case "mascotEnabled":
      return applyMascotPatch(home, config, { enabled: Boolean(value) }, persistFns.setMascotConfig)
    case "mascotStyle":
      return applyMascotPatch(
        home,
        config,
        { style: value as MascotStyle },
        persistFns.setMascotConfig
      )
    case "flag": {
      const enabled = Boolean(value)
      const patch = { [target.key]: enabled } as Partial<ResolvedConfig>
      const persisted = tryPersist(() => writeFlag(home, target.key, enabled))
      return { patch, invalidate: target.key !== "screenReader", persisted }
    }
    case "configValue": {
      const strVal = String(value)
      const patch = { [target.key]: strVal } as Partial<ResolvedConfig>
      const persisted = tryPersist(() => writeScalar(home, target.key, strVal))
      return { patch, invalidate: target.key !== "locale", persisted }
    }
    case "numberValue": {
      // Arrives as a string from an enum row; the schema stores a number.
      const num = Number(value)
      const patch = { [target.key]: num } as Partial<ResolvedConfig>
      const persisted = tryPersist(() => writeNumber(home, target.key, num))
      return { patch, invalidate: true, persisted }
    }
    case "clipboard": {
      // osc52 is a string mode; osc52MaxBytes a number. Read live at copy
      // time from state.config, so no SendOptions invalidation needed.
      const clipPatch = (
        target.key === "osc52" ? { osc52: String(value) } : { osc52MaxBytes: Number(value) }
      ) as ClipboardConfig
      const patch: Partial<ResolvedConfig> = { clipboard: { ...config.clipboard, ...clipPatch } }
      const persisted = tryPersist(() => writeClipboard(home, clipPatch))
      return { patch, invalidate: false, persisted }
    }
    case "builtinTool": {
      const toolPatch = { [target.key]: Boolean(value) } as Partial<BuiltinToolsConfig>
      const patch: Partial<ResolvedConfig> = {
        builtinTools: { ...config.builtinTools, ...toolPatch },
      }
      const persisted = tryPersist(() => writeBuiltinTools(home, toolPatch))
      return { patch, invalidate: true, persisted }
    }
    case "gitWorkflow": {
      // ON restores the default trailer/footer text (clears the key so the
      // resolver's default applies); OFF stores an explicit `false`.
      // Read live by the /commit and /pr controllers — no SendOptions
      // invalidation needed.
      const gitPatch = { [target.key]: value === true ? undefined : false }
      const patch: Partial<ResolvedConfig> = { git: { ...config.git, ...gitPatch } }
      const persisted = tryPersist(() => writeGit(home, gitPatch))
      return { patch, invalidate: false, persisted }
    }
    case "logging": {
      // fileLevel is a string enum; the rotation sizes are numbers. Read
      // live by the log-file writers — no SendOptions invalidation needed.
      const logPatch = (
        target.key === "fileLevel" ? { fileLevel: String(value) } : { [target.key]: Number(value) }
      ) as CliLoggingConfig
      const patch: Partial<ResolvedConfig> = { logging: { ...config.logging, ...logPatch } }
      const persisted = tryPersist(() => writeLogging(home, logPatch))
      return { patch, invalidate: false, persisted }
    }
    case "hook": {
      const enabled = Boolean(value)
      const patch: Partial<ResolvedConfig> = {
        builtinHookOverrides: { ...config.builtinHookOverrides, [target.id]: enabled },
      }
      const persisted = tryPersist(() => writeHook(home, target.id, enabled))
      return { patch, invalidate: true, persisted }
    }
    case "render": {
      // Numeric prefs arrive as a string from an enum row; booleans as a
      // boolean from a toggle. Display-only — no SendOptions invalidation.
      const rawValue = NUMERIC_RENDER_KEYS.has(target.key) ? Number(value) : Boolean(value)
      const renderPatch = { [target.key]: rawValue } as RenderConfig
      const patch: Partial<ResolvedConfig> = { render: { ...config.render, ...renderPatch } }
      const persisted = tryPersist(() => writeRender(home, renderPatch))
      return { patch, invalidate: false, persisted }
    }
    case "autosuggest": {
      const autoPatch: Partial<AutosuggestConfig> = { [target.key]: Boolean(value) }
      const patch: Partial<ResolvedConfig> = {
        autosuggest: { ...config.autosuggest, ...autoPatch },
      }
      const persisted = tryPersist(() => writeAutosuggest(home, autoPatch))
      return { patch, invalidate: false, persisted }
    }
    case "sandbox":
      return applySandboxToggle(home, config, Boolean(value), persistFns.setSandboxConfig)
    default: {
      const _exhaustive: never = target
      return _exhaustive
    }
  }
}
