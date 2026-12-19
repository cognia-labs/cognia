"use client"

import { useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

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
import { renderMcpConfigValue } from "@/lib/mcp/config-transfer"
import type { McpConfigValue, McpServerConfig, McpTransport } from "@cognia/agent-config-types"
import { KvEditor } from "./kv-editor"
import {
  MCP_TRANSPORT_VALUES,
  kvRowsToObject,
  objectToKvRows,
  type KvRow,
  type McpEditorInitial,
} from "./mcp-server-utils"

interface EditorDraft {
  config: McpServerConfig
  // Text fields can temporarily hold incomplete edits.
  argsText?: string
  rows?: KvRow[]
  json?: string
}

// Positions can change when the user inserts an argument or renames a key.
// Only restore references that already belonged to this field.
function restoreReferences(original: McpConfigValue[]) {
  const refs = new Map<string, McpConfigValue>()
  for (const value of original) {
    if (value && typeof value === "object" && typeof value.secretRef === "string")
      refs.set(renderMcpConfigValue(value), value)
  }
  return (value: string) => refs.get(value) ?? value
}

interface EditorProps {
  initial: McpEditorInitial
  onCancel: () => void
  onSave: (data: McpEditorInitial) => Promise<void>
}

/**
 * Create/edit form for a single MCP server. Form ⇄ JSON toggle, transport-aware
 * config sections (stdio command+args+env, http/sse url+headers).
 *
 * Note: `appsEnabled` is intentionally NOT in the save payload — the per-agent
 * chip group is the only writer, so emitting it here would race chip clicks.
 * Callers that need a default for *new* servers merge `appsEnabled` themselves.
 */
export function McpServerEditor({ initial, onCancel, onSave }: EditorProps) {
  const t = useTranslations("mcp.editor")
  const tErrors = useTranslations("mcp.editor.errors")
  const [name, setName] = useState(initial.name)
  const [transport, setTransport] = useState<McpTransport>(initial.transport)
  const [enabled, setEnabled] = useState(initial.enabled)
  const [saving, setSaving] = useState(false)

  // HTTP and SSE share one endpoint draft. Stdio has its own draft, even
  // while the JSON editor is open, so changing transport cannot mix options.
  const [stdio, setStdio] = useState<EditorDraft>({
    config: initial.transport === "stdio" ? initial.config : {},
  })
  const [remote, setRemote] = useState<EditorDraft>({
    config: initial.transport === "stdio" ? {} : initial.config,
  })
  const draft = transport === "stdio" ? stdio : remote
  const setDraft = transport === "stdio" ? setStdio : setRemote
  const { config: source, json: configText } = draft
  const showJson = configText !== undefined
  const command = typeof source.command === "string" ? source.command : ""
  const cwd = typeof source.cwd === "string" ? source.cwd : ""
  const url = renderMcpConfigValue(source.url)
  const allowPrivateNetwork = source.allowPrivateNetwork === true
  const args = Array.isArray(source.args) ? source.args : []
  const argsText = draft.argsText ?? args.map(renderMcpConfigValue).join("\n")
  const mapKey = transport === "stdio" ? "env" : "headers"
  const originalMap = source[mapKey] ?? {}
  const rows =
    draft.rows ??
    objectToKvRows(
      Object.fromEntries(
        Object.entries(originalMap).map(([key, value]) => [key, renderMcpConfigValue(value)])
      )
    )
  const setRows = (rows: KvRow[]) => setDraft({ ...draft, rows })

  // Patch edited fields only. Scope, cwd and other options have no form
  // control, and secret locators must stay typed references on round trip.
  const buildConfig = (): McpServerConfig => {
    const config = { ...source }
    if (draft.argsText !== undefined) {
      const editedArgs = draft.argsText
        .split("\n")
        .map((arg) => arg.trim())
        .filter(Boolean)
      if (editedArgs.length) config.args = editedArgs.map(restoreReferences(args))
      else delete config.args
    }
    if (draft.rows) {
      const entries = Object.entries(kvRowsToObject(draft.rows))
      if (entries.length) {
        const restore = restoreReferences(Object.values(originalMap))
        config[mapKey] = Object.fromEntries(entries.map(([key, value]) => [key, restore(value)]))
      } else delete config[mapKey]
    }
    return config
  }

  const readJson = (errorKey: "jsonRevertFailed" | "invalidJson"): McpServerConfig | null => {
    try {
      const parsed = JSON.parse(configText ?? "") as unknown
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as McpServerConfig
      }
      toast.error(tErrors("configObjectRequired"))
    } catch (err) {
      toast.error(tErrors(errorKey, { error: err instanceof Error ? err.message : String(err) }))
    }
    return null
  }

  const toggleJson = () => {
    if (!showJson) {
      setDraft({ ...draft, json: JSON.stringify(buildConfig(), null, 2) })
      return
    }
    const config = readJson("jsonRevertFailed")
    if (config) setDraft({ config })
  }

  const submit = async () => {
    if (!name.trim()) {
      toast.error(tErrors("nameRequired"))
      return
    }
    const config = showJson ? readJson("invalidJson") : buildConfig()
    if (!config) return
    if (!showJson) {
      if (transport === "stdio" && !command.trim()) {
        toast.error(tErrors("commandRequired"))
        return
      }
      if (transport !== "stdio" && !url.trim()) {
        toast.error(tErrors("urlRequired"))
        return
      }
    }
    setSaving(true)
    try {
      // Deny rules are edited in the detail pane's Tools card, which needs the
      // discovered tool list to be meaningful. Pass them through untouched so
      // saving a config edit can never quietly widen what the model may call.
      await onSave({
        name: name.trim(),
        transport,
        config,
        enabled,
        disallowedTools: initial.disallowedTools,
      })
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="space-y-3" data-testid="mcp-server-editor">
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <div className="space-y-1">
          <Label className="text-xs">{t("name")}</Label>
          <Input
            placeholder={t("placeholderName")}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </div>
        <div className="space-y-1">
          <Label className="text-xs">{t("transport")}</Label>
          <Select value={transport} onValueChange={(v) => setTransport(v as McpTransport)}>
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {MCP_TRANSPORT_VALUES.map((tr) => (
                <SelectItem key={tr} value={tr}>
                  {tr}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      <div className="flex items-center justify-between">
        <Label className="text-xs">{t("config")}</Label>
        <Button
          type="button"
          variant="link"
          size="sm"
          className="h-auto p-0 text-[10px] font-normal text-muted-foreground hover:text-foreground"
          onClick={toggleJson}
        >
          {showJson ? t("showForm") : t("showJson")}
        </Button>
      </div>

      {showJson ? (
        <Textarea
          rows={8}
          value={configText}
          onChange={(e) => setDraft({ ...draft, json: e.target.value })}
          className="font-mono text-xs"
          spellCheck={false}
          aria-label={t("config")}
        />
      ) : transport === "stdio" ? (
        <div className="space-y-3 rounded-md border border-transparent bg-muted/60 p-3">
          <div className="space-y-1">
            <Label className="text-[10px] uppercase tracking-wider text-muted-foreground">
              {t("command")}
            </Label>
            <Input
              value={command}
              onChange={(e) =>
                setDraft({ ...draft, config: { ...source, command: e.target.value } })
              }
              placeholder={t("placeholderCommand")}
              className="font-mono text-xs"
            />
          </div>
          <div className="space-y-1">
            <Label className="text-[10px] uppercase tracking-wider text-muted-foreground">
              {t("args")}
            </Label>
            <Textarea
              rows={4}
              value={argsText}
              onChange={(e) => setDraft({ ...draft, argsText: e.target.value })}
              placeholder={t("placeholderArgs")}
              className="font-mono text-xs"
              spellCheck={false}
            />
          </div>
          <div className="space-y-1">
            <Label className="text-[10px] uppercase tracking-wider text-muted-foreground">
              {t("cwd")}
            </Label>
            <Input
              value={cwd}
              onChange={(e) => {
                const next = e.target.value
                const nextConfig = { ...source }
                if (next.trim()) nextConfig.cwd = next
                else delete nextConfig.cwd
                setDraft({ ...draft, config: nextConfig })
              }}
              placeholder={t("placeholderCwd")}
              className="font-mono text-xs"
            />
          </div>
          <KvEditor
            label={t("env")}
            maskValues
            rows={rows}
            onChange={setRows}
            keyPlaceholder={t("placeholderEnvKey")}
            valuePlaceholder={t("placeholderEnvValue")}
          />
        </div>
      ) : (
        <div className="space-y-3 rounded-md border border-transparent bg-muted/60 p-3">
          <div className="space-y-1">
            <Label className="text-[10px] uppercase tracking-wider text-muted-foreground">
              {t("url")}
            </Label>
            <Input
              value={url}
              onChange={(e) =>
                setDraft({
                  ...draft,
                  config: { ...source, url: e.target.value },
                })
              }
              placeholder={t("placeholderUrl")}
              className="font-mono text-xs"
            />
          </div>
          <label className="flex items-start justify-between gap-3 rounded-md bg-background/60 px-2.5 py-2">
            <span className="space-y-0.5">
              <span className="block text-xs font-medium">{t("allowPrivateNetwork")}</span>
              <span className="block text-[10px] text-muted-foreground">
                {t("allowPrivateNetworkHint")}
              </span>
            </span>
            <Switch
              checked={allowPrivateNetwork}
              onCheckedChange={(checked) => {
                const nextConfig = { ...source }
                if (checked) nextConfig.allowPrivateNetwork = true
                else delete nextConfig.allowPrivateNetwork
                setDraft({ ...draft, config: nextConfig })
              }}
            />
          </label>
          <KvEditor
            label={t("headers")}
            maskValues
            rows={rows}
            onChange={setRows}
            keyPlaceholder={t("placeholderHeaderKey")}
            valuePlaceholder={t("placeholderHeaderValue")}
          />
        </div>
      )}

      <p className="text-[10px] text-muted-foreground">{t("forwardedNote")}</p>

      <p className="text-[10px] text-muted-foreground">{t("toolRulesElsewhere")}</p>

      <div className="flex items-center justify-between">
        <label className="flex items-center gap-2 text-xs">
          <Switch checked={enabled} onCheckedChange={setEnabled} />
          {t("enabled")}
        </label>
        <div className="flex gap-2">
          <Button variant="ghost" size="sm" onClick={onCancel}>
            {t("cancel")}
          </Button>
          <Button size="sm" onClick={submit} disabled={saving}>
            {saving ? t("saving") : t("save")}
          </Button>
        </div>
      </div>
    </div>
  )
}
