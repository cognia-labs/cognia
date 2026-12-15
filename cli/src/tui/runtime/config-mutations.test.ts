import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { DEFAULT_RESOLVED_CONFIG, type ResolvedConfig } from "../../config/schema"
import { SETTINGS_FORM_FIELDS } from "../commands/registry"
import {
  DEFAULT_SANDBOX_CONFIG,
  applyConfigFieldMutation,
  applyMascotPatch,
  applySandboxToggle,
  applySettingsFieldUpdate,
  applyStatusBarPatch,
  isSettingsFormField,
} from "./config-mutations"

const baseConfig: ResolvedConfig = {
  ...DEFAULT_RESOLVED_CONFIG,
  cwd: "/work",
  statusBar: { theme: "default" },
  mascot: { enabled: true, style: "clawd" },
  git: { coauthorTrailer: false },
  clipboard: { osc52: "auto" },
  logging: { fileLevel: "info" },
  render: { toolResultMaxLines: 20 },
  autosuggest: { local: true },
  builtinTools: { ...DEFAULT_RESOLVED_CONFIG.builtinTools, coreFiles: true },
  builtinHookOverrides: { "h-prev": true },
}

describe("config-mutations", () => {
  describe("isSettingsFormField", () => {
    it("matches every canonical SETTINGS_FORM_FIELDS entry and rejects unknown keys", () => {
      for (const field of SETTINGS_FORM_FIELDS) {
        expect(isSettingsFormField(field)).toBe(true)
      }
      expect(isSettingsFormField("unknownField")).toBe(false)
      expect(isSettingsFormField("")).toBe(false)
    })
  })

  describe("applyStatusBarPatch & applyMascotPatch", () => {
    it("merges statusBar patch and reports persistence outcome", () => {
      const persist = jest.fn()
      const ok = applyStatusBarPatch("/home", baseConfig, { theme: "dim" }, persist)
      expect(persist).toHaveBeenCalledWith("/home", { theme: "dim" })
      expect(ok).toEqual({
        patch: { statusBar: { theme: "dim" } },
        invalidate: false,
        persisted: true,
      })

      const fail = applyStatusBarPatch("/home", baseConfig, { theme: "dim" }, () => {
        throw new Error("EACCES")
      })
      expect(fail.persisted).toBe(false)
      expect(fail.patch).toEqual({ statusBar: { theme: "dim" } })
    })

    it("merges mascot patch and preserves sibling fields", () => {
      const persist = jest.fn()
      const res = applyMascotPatch("/home", baseConfig, { enabled: false }, persist)
      expect(persist).toHaveBeenCalledWith("/home", { enabled: false })
      expect(res).toEqual({
        patch: { mascot: { enabled: false, style: "clawd" } },
        invalidate: false,
        persisted: true,
      })

      const fail = applyMascotPatch("/home", baseConfig, { style: "cat" }, () => false)
      expect(fail.persisted).toBe(false)
    })
  })

  describe("applySandboxToggle", () => {
    it("falls back to DEFAULT_SANDBOX_CONFIG when config.sandbox is absent", () => {
      const persist = jest.fn()
      const res = applySandboxToggle("/home", { ...baseConfig, sandbox: undefined }, false, persist)
      expect(persist).toHaveBeenCalledWith("/home", { enabled: false })
      expect(res).toEqual({
        patch: { sandbox: { ...DEFAULT_SANDBOX_CONFIG, enabled: false } },
        invalidate: true,
        persisted: true,
      })
    })

    it("preserves existing sandbox tier and policy when toggling", () => {
      const cfg: ResolvedConfig = {
        ...baseConfig,
        sandbox: { enabled: true, tier: "microvm", policy: { network: "on" } },
      }
      const res = applySandboxToggle("/home", cfg, false, null)
      expect(res).toEqual({
        patch: { sandbox: { enabled: false, tier: "microvm", policy: { network: "on" } } },
        invalidate: true,
        persisted: false,
      })
    })

    it("reports persisted: false when persistFn throws", () => {
      const res = applySandboxToggle("/home", baseConfig, true, () => {
        throw new Error("read-only")
      })
      expect(res.persisted).toBe(false)
      expect(res.invalidate).toBe(true)
      expect(res.patch.sandbox?.enabled).toBe(true)
    })
  })

  describe("applySettingsFieldUpdate", () => {
    it("updates systemPrompt (non-empty and empty clearing)", () => {
      const setConfigValue = jest.fn()
      expect(
        applySettingsFieldUpdate("/home", baseConfig, "systemPrompt", "Be concise", {
          setConfigValue,
        })
      ).toEqual({
        patch: { systemPrompt: "Be concise" },
        invalidate: true,
        persisted: true,
      })
      expect(setConfigValue).toHaveBeenCalledWith("/home", "systemPrompt", "Be concise")

      expect(
        applySettingsFieldUpdate("/home", baseConfig, "systemPrompt", "", { setConfigValue })
      ).toEqual({
        patch: { systemPrompt: undefined },
        invalidate: true,
        persisted: true,
      })
    })

    it.each(["skillDirs", "allowedTools", "disabledTools"] as const)(
      "splits whitespace-separated array values for %s and clears on blank input",
      (field) => {
        const setStringArrayConfig = jest.fn()
        const filled = applySettingsFieldUpdate("/home", baseConfig, field, "  a   b\tc ", {
          setStringArrayConfig,
        })
        expect(setStringArrayConfig).toHaveBeenCalledWith("/home", field, ["a", "b", "c"])
        expect(filled).toEqual({
          patch: { [field]: ["a", "b", "c"] },
          invalidate: true,
          persisted: true,
        })

        const cleared = applySettingsFieldUpdate("/home", baseConfig, field, "   ", {
          setStringArrayConfig,
        })
        expect(setStringArrayConfig).toHaveBeenLastCalledWith("/home", field, [])
        expect(cleared).toEqual({
          patch: { [field]: undefined },
          invalidate: true,
          persisted: true,
        })
      }
    )

    it("updates gitProtectedBranches and gitBaseBranch while preserving sibling git fields", () => {
      const setGitWorkflowConfig = jest.fn()
      const branches = applySettingsFieldUpdate(
        "/home",
        baseConfig,
        "gitProtectedBranches",
        "main release",
        { setGitWorkflowConfig }
      )
      expect(setGitWorkflowConfig).toHaveBeenCalledWith("/home", {
        protectedBranches: ["main", "release"],
      })
      expect(branches).toEqual({
        patch: { git: { coauthorTrailer: false, protectedBranches: ["main", "release"] } },
        invalidate: true,
        persisted: true,
      })

      const clearedBranches = applySettingsFieldUpdate(
        "/home",
        baseConfig,
        "gitProtectedBranches",
        "",
        { setGitWorkflowConfig }
      )
      expect(clearedBranches.patch).toEqual({
        git: { coauthorTrailer: false, protectedBranches: undefined },
      })

      const baseBranch = applySettingsFieldUpdate("/home", baseConfig, "gitBaseBranch", "  dev  ", {
        setGitWorkflowConfig,
      })
      expect(setGitWorkflowConfig).toHaveBeenLastCalledWith("/home", { baseBranch: "dev" })
      expect(baseBranch).toEqual({
        patch: { git: { coauthorTrailer: false, baseBranch: "dev" } },
        invalidate: true,
        persisted: true,
      })

      const clearedBase = applySettingsFieldUpdate("/home", baseConfig, "gitBaseBranch", "   ", {
        setGitWorkflowConfig,
      })
      expect(clearedBase.patch).toEqual({
        git: { coauthorTrailer: false, baseBranch: undefined },
      })
    })

    it("returns an empty no-op patch for an unknown field", () => {
      expect(applySettingsFieldUpdate("/home", baseConfig, "notAField", "x")).toEqual({
        patch: {},
        invalidate: false,
        persisted: true,
      })
    })

    it("returns the live patch with persisted: false when disk write fails", () => {
      const res = applySettingsFieldUpdate("/home", baseConfig, "systemPrompt", "hi", {
        setConfigValue: () => {
          throw new Error("EROFS")
        },
      })
      expect(res).toEqual({
        patch: { systemPrompt: "hi" },
        invalidate: true,
        persisted: false,
      })
    })
  })

  describe("applyConfigFieldMutation", () => {
    it("covers every SettingsApplyTarget variant with exact patch, invalidation, and persistence", () => {
      const fns = {
        setConfigValue: jest.fn(),
        setStatusBarConfig: jest.fn(),
        setMascotConfig: jest.fn(),
        setBooleanFlag: jest.fn(),
        setNumberConfig: jest.fn(),
        setClipboardConfig: jest.fn(),
        setBuiltinTools: jest.fn(),
        setGitWorkflowConfig: jest.fn(),
        setLoggingConfig: jest.fn(),
        setBuiltinHookOverride: jest.fn(),
        setRenderConfig: jest.fn(),
        setAutosuggestConfig: jest.fn(),
        setSandboxConfig: jest.fn(),
      }

      expect(applyConfigFieldMutation("/h", baseConfig, { kind: "theme" }, "dracula", fns)).toEqual(
        { patch: { theme: "dracula" }, invalidate: false, persisted: true }
      )
      expect(fns.setConfigValue).toHaveBeenCalledWith("/h", "theme", "dracula")

      expect(
        applyConfigFieldMutation("/h", baseConfig, { kind: "outputStyle" }, "concise", fns)
      ).toEqual({ patch: { outputStyle: "concise" }, invalidate: true, persisted: true })
      expect(fns.setConfigValue).toHaveBeenCalledWith("/h", "outputStyle", "concise")

      expect(
        applyConfigFieldMutation("/h", baseConfig, { kind: "statusTheme" }, "vivid", fns)
      ).toEqual({ patch: { statusBar: { theme: "vivid" } }, invalidate: false, persisted: true })
      expect(fns.setStatusBarConfig).toHaveBeenCalledWith("/h", { theme: "vivid" })

      expect(
        applyConfigFieldMutation("/h", baseConfig, { kind: "mascotEnabled" }, false, fns)
      ).toEqual({
        patch: { mascot: { enabled: false, style: "clawd" } },
        invalidate: false,
        persisted: true,
      })
      expect(fns.setMascotConfig).toHaveBeenCalledWith("/h", { enabled: false })

      expect(
        applyConfigFieldMutation("/h", baseConfig, { kind: "mascotStyle" }, "cat", fns)
      ).toEqual({
        patch: { mascot: { enabled: true, style: "cat" } },
        invalidate: false,
        persisted: true,
      })
      expect(fns.setMascotConfig).toHaveBeenCalledWith("/h", { style: "cat" })

      expect(
        applyConfigFieldMutation("/h", baseConfig, { kind: "flag", key: "autoRoute" }, true, fns)
      ).toEqual({ patch: { autoRoute: true }, invalidate: true, persisted: true })
      expect(fns.setBooleanFlag).toHaveBeenCalledWith("/h", "autoRoute", true)

      expect(
        applyConfigFieldMutation("/h", baseConfig, { kind: "flag", key: "screenReader" }, true, fns)
      ).toEqual({ patch: { screenReader: true }, invalidate: false, persisted: true })

      expect(
        applyConfigFieldMutation(
          "/h",
          baseConfig,
          { kind: "configValue", key: "locale" },
          "zh-CN",
          fns
        )
      ).toEqual({ patch: { locale: "zh-CN" }, invalidate: false, persisted: true })

      expect(
        applyConfigFieldMutation(
          "/h",
          baseConfig,
          { kind: "configValue", key: "skillLoadMode" },
          "eager",
          fns
        )
      ).toEqual({ patch: { skillLoadMode: "eager" }, invalidate: true, persisted: true })

      expect(
        applyConfigFieldMutation(
          "/h",
          baseConfig,
          { kind: "numberValue", key: "aiSdkMaxSteps" },
          "64",
          fns
        )
      ).toEqual({ patch: { aiSdkMaxSteps: 64 }, invalidate: true, persisted: true })
      expect(fns.setNumberConfig).toHaveBeenCalledWith("/h", "aiSdkMaxSteps", 64)

      expect(
        applyConfigFieldMutation("/h", baseConfig, { kind: "clipboard", key: "osc52" }, "on", fns)
      ).toEqual({ patch: { clipboard: { osc52: "on" } }, invalidate: false, persisted: true })
      expect(
        applyConfigFieldMutation(
          "/h",
          baseConfig,
          { kind: "clipboard", key: "osc52MaxBytes" },
          "65536",
          fns
        )
      ).toEqual({
        patch: { clipboard: { osc52: "auto", osc52MaxBytes: 65536 } },
        invalidate: false,
        persisted: true,
      })

      expect(
        applyConfigFieldMutation(
          "/h",
          baseConfig,
          { kind: "builtinTool", key: "codeGraph" },
          true,
          fns
        )
      ).toEqual({
        patch: { builtinTools: { ...baseConfig.builtinTools, codeGraph: true } },
        invalidate: true,
        persisted: true,
      })
      expect(fns.setBuiltinTools).toHaveBeenCalledWith("/h", { codeGraph: true })

      expect(
        applyConfigFieldMutation(
          "/h",
          baseConfig,
          { kind: "gitWorkflow", key: "coauthorTrailer" },
          true,
          fns
        )
      ).toEqual({
        patch: { git: { coauthorTrailer: undefined } },
        invalidate: false,
        persisted: true,
      })
      expect(
        applyConfigFieldMutation(
          "/h",
          baseConfig,
          { kind: "gitWorkflow", key: "prFooter" },
          false,
          fns
        )
      ).toEqual({
        patch: { git: { coauthorTrailer: false, prFooter: false } },
        invalidate: false,
        persisted: true,
      })

      expect(
        applyConfigFieldMutation(
          "/h",
          baseConfig,
          { kind: "logging", key: "fileLevel" },
          "debug",
          fns
        )
      ).toEqual({
        patch: { logging: { fileLevel: "debug" } },
        invalidate: false,
        persisted: true,
      })
      expect(
        applyConfigFieldMutation(
          "/h",
          baseConfig,
          { kind: "logging", key: "mcpLogMaxKb" },
          "2048",
          fns
        )
      ).toEqual({
        patch: { logging: { fileLevel: "info", mcpLogMaxKb: 2048 } },
        invalidate: false,
        persisted: true,
      })

      expect(
        applyConfigFieldMutation("/h", baseConfig, { kind: "hook", id: "h-new" }, false, fns)
      ).toEqual({
        patch: { builtinHookOverrides: { "h-prev": true, "h-new": false } },
        invalidate: true,
        persisted: true,
      })
      expect(fns.setBuiltinHookOverride).toHaveBeenCalledWith("/h", "h-new", false)

      expect(
        applyConfigFieldMutation(
          "/h",
          baseConfig,
          { kind: "render", key: "toolResultMaxLines" },
          "40",
          fns
        )
      ).toEqual({
        patch: { render: { toolResultMaxLines: 40 } },
        invalidate: false,
        persisted: true,
      })
      expect(
        applyConfigFieldMutation(
          "/h",
          baseConfig,
          { kind: "render", key: "clickToExpand" },
          false,
          fns
        )
      ).toEqual({
        patch: { render: { toolResultMaxLines: 20, clickToExpand: false } },
        invalidate: false,
        persisted: true,
      })

      expect(
        applyConfigFieldMutation("/h", baseConfig, { kind: "autosuggest", key: "ai" }, true, fns)
      ).toEqual({
        patch: { autosuggest: { local: true, ai: true } },
        invalidate: false,
        persisted: true,
      })
      expect(fns.setAutosuggestConfig).toHaveBeenCalledWith("/h", { ai: true })

      expect(
        applyConfigFieldMutation("/h", baseConfig, { kind: "sandbox", key: "enabled" }, false, fns)
      ).toEqual({
        patch: { sandbox: { ...DEFAULT_SANDBOX_CONFIG, enabled: false } },
        invalidate: true,
        persisted: true,
      })
      expect(fns.setSandboxConfig).toHaveBeenCalledWith("/h", { enabled: false })
    })

    it("persists to disk using default mutate helpers when no overrides are injected", () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "config-mutations-"))
      try {
        const res = applyConfigFieldMutation(
          home,
          baseConfig,
          { kind: "flag", key: "autoRoute" },
          true
        )
        expect(res).toEqual({ patch: { autoRoute: true }, invalidate: true, persisted: true })
        const written = JSON.parse(fs.readFileSync(path.join(home, "config.json"), "utf8"))
        expect(written.autoRoute).toBe(true)
      } finally {
        fs.rmSync(home, { recursive: true, force: true })
      }
    })

    it("treats a false return from setConfigValue as persisted: false", () => {
      const res = applyConfigFieldMutation("/h", baseConfig, { kind: "theme" }, "dracula", {
        setConfigValue: () => false,
      })
      expect(res).toEqual({ patch: { theme: "dracula" }, invalidate: false, persisted: false })
    })
  })
})
