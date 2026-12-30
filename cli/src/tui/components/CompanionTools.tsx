import React, { useEffect, useRef, useState } from "react"
import { Box, Text, useApp } from "ink"
import { supportsPreviewAutomation } from "../runtime/terminal-browser-compat"
import { satisfiesMinVersion } from "@/lib/cli-bridge/minimum-version"
import type { CompanionRequirement } from "../state/types"
import { enableInstalledSkill, importInstalledSkill } from "../../skill/installed-skill"
import { useCliTranslations } from "../i18n"
import { sanitizeTerminalText } from "../render/terminal-block"
import {
  checkBrowserLaunch,
  browserCheckArgs,
  companionSkillOptions,
  inspectCompanions,
  runCompanionInstall,
  type CompanionContext,
  type CompanionRow,
} from "../runtime/companion-tools"
import {
  openPreview,
  previewSetupReady,
  preparePreview,
  previewArgs,
  PreviewError,
  type PreviewPlan,
  type PreviewResult,
} from "../runtime/preview-controller"
import type { InstallMethod } from "../runtime/tool-install"
import { useTheme } from "../theme/context"
import { BackendInstall } from "./BackendInstall"
import { FilterableListPanel, useListPanelCursor, useListPanelInput } from "./FilterableListPanel"
import { windowList } from "./list-window"
import { OverlayFooter } from "./OverlayFooter"

export interface CompanionToolsProps extends Pick<CompanionContext, "config" | "home" | "osHome"> {
  initialTool?: string
  previewTarget?: string
  agentPreview?: boolean
  requiredTools?: CompanionRequirement[]
  width?: number | string
  maxRows?: number
  onClose: () => void
  onSkillsChanged: (id: string, enabled: boolean) => void
  /** Always notify the host to retire any prior binding, including after a manual open. */
  onPreview?: (result: PreviewResult, signal: AbortSignal) => boolean | Promise<boolean>
}

type Choice =
  | { kind: "command"; method: InstallMethod }
  | { kind: "preview"; plan: PreviewPlan }
  | { kind: "launch" | "refresh" | "import" | "enable" }
type Progress = { name: string; display: string; output: string; installing: boolean }
const clean = (text: string) => sanitizeTerminalText(text).replaceAll("\n", " ")

function choicesFor(
  tool: CompanionRow | undefined,
  plan?: PreviewPlan,
  minVersion?: string
): Choice[] {
  const options: Choice[] = []
  if (!tool) return options
  if (tool.available) {
    if (plan && tool.compatibility?.split) options.push({ kind: "preview", plan })
    if (tool.configure) options.push({ kind: "command", method: tool.configure })
    if (tool.name === "agent-browser") options.push({ kind: "launch" })
    if (tool.skillInfo?.status === "ready" && !tool.skillInfo.enabled)
      options.push({ kind: "enable" })
    if (tool.skillInfo?.status === "unimported" || tool.skillInfo?.status === "invalid")
      options.push({ kind: "import" })
  }
  if (
    tool.compatibility?.level !== "unsupported" &&
    (!tool.available ||
      tool.compatibility?.reason === "version" ||
      !satisfiesMinVersion(tool.version, minVersion))
  ) {
    for (const method of tool.methods) options.push({ kind: "command", method })
  }
  options.push({ kind: "refresh" })
  return options
}

/** One visible decision per side effect. Install and optional setup never
 * follow a tool selection without a second explicit confirmation. */
export function CompanionTools(props: CompanionToolsProps) {
  const {
    config,
    home,
    osHome,
    initialTool,
    previewTarget,
    width,
    maxRows = 10,
    onClose,
    onSkillsChanged,
    onPreview,
  } = props
  const t = useCliTranslations("cliUiTools")
  const theme = useTheme()
  const { suspendTerminal } = useApp()
  const initial = previewTarget !== undefined ? "terminal-browser" : initialTool
  const [selected, setSelected] = useState(initial)
  const [query, setQuery] = useState("")
  const [message, setMessage] = useState("")
  const [browserReady, setBrowserReady] = useState(false)
  const [rows, setRows] = useState<CompanionRow[]>([])
  const [plan, setPlan] = useState<PreviewPlan>()
  const [decision, setDecision] = useState<Choice>()
  const [progress, setProgress] = useState<Progress>()
  const [revision, setRevision] = useState(0)
  const pending = useRef<AbortController | null>(null)
  const requirement = (name: string) => props.requiredTools?.find((entry) => entry.name === name)
  const visible = props.requiredTools ? rows.filter((row) => requirement(row.name)) : rows
  const filtered = visible.filter((row) => row.name.includes(query.trim().toLowerCase()))
  const tool = visible.find((row) => row.name === selected)
  const bind = Boolean(
    props.agentPreview && tool?.setupReady && supportsPreviewAutomation(tool.version)
  )
  const options = choicesFor(tool, plan, tool && requirement(tool.name)?.minVersion)
  const list = tool ? options : filtered
  const { index, setIndex, moveBy } = useListPanelCursor(list.length)
  const refresh = () => {
    setRows([])
    setPlan(undefined)
    setBrowserReady(false)
    setRevision((i) => i + 1)
  }

  useEffect(() => {
    let stale = false
    const scan = async () => {
      try {
        const inventory = await inspectCompanions({ config, home, osHome })
        const prepared = previewTarget ? await preparePreview(previewTarget, config) : undefined
        if (stale) return
        setRows(inventory)
        setPlan(prepared)
        if (previewTarget === "") setMessage(t("previewUsage"))
      } catch (error) {
        if (!stale) setMessage(t(error instanceof PreviewError ? error.reason : "unavailable"))
      }
    }
    void scan()
    return () => {
      stale = true
    }
  }, [config, home, osHome, previewTarget, revision, t])

  useEffect(
    () => () => {
      pending.current?.abort()
      pending.current = null
    },
    []
  )

  const title = (choice: Choice) => {
    switch (choice.kind) {
      case "command":
        return choice.method.display
      case "preview":
        return t("launch")
      case "launch":
        return t("browserCheck")
      case "refresh":
        return t("recheck")
      case "enable":
        return t("enable", { name: tool!.name })
      case "import":
        return t("refreshSkill", { name: tool!.name })
    }
  }
  const execute = async (choice: Choice) => {
    if (!tool || pending.current) return
    const request = new AbortController()
    const { signal } = request
    pending.current = request
    setDecision(undefined)
    setMessage("")
    setProgress({
      name: tool.name,
      display: title(choice),
      output: "",
      installing: choice.kind === "command",
    })
    const onLine = (line: string) => {
      if (pending.current === request)
        setProgress(
          (prev) => prev && { ...prev, output: (prev.output + clean(line) + "\n").slice(-16_384) }
        )
    }
    let result = "completed"
    try {
      const setup =
        tool.name === "terminal-browser" &&
        choice.kind === "command" &&
        choice.method.kind === "configure"
      if (choice.kind === "preview" || setup) {
        const fresh = (await inspectCompanions({ config, home, osHome })).find(
          (row) => row.name === tool.name
        )
        signal.throwIfAborted()
        if (
          !fresh?.available ||
          fresh.version !== tool.version ||
          (choice.kind === "preview" &&
            (!fresh.compatibility?.split || fresh.setupReady !== tool.setupReady)) ||
          (setup && !fresh.configure) ||
          ((setup || !fresh.setupReady) &&
            JSON.stringify(fresh.conflicts) !== JSON.stringify(tool.conflicts))
        )
          throw new PreviewError("unavailable")
      }
      if (choice.kind === "command") {
        const { method } = choice
        let ok = false
        const run = async () => {
          ok = (await runCompanionInstall(tool.name, method, { signal, onLine })).ok
        }
        if (tool.name === "terminal-browser" && method.kind === "configure") {
          if (!suspendTerminal) throw new PreviewError("unavailable")
          await suspendTerminal(run)
        } else await run()
        if (!ok) result = "failure"
        else if (method.kind !== "configure") result = "installed"
        if (tool.name === "agent-browser") setBrowserReady(false)
      } else if (choice.kind === "preview") {
        const opened = await openPreview(choice.plan, signal, { bind })
        const canBind = bind && opened.binding && (await previewSetupReady())
        signal.throwIfAborted()
        const registered = await onPreview?.(
          canBind ? opened : { cwd: opened.cwd, target: opened.target },
          signal
        )
        result = canBind && registered ? "opened" : "manualOnly"
      } else if (choice.kind === "launch") {
        const verified = await checkBrowserLaunch(signal)
        if (!signal.aborted) setBrowserReady(verified)
        result = verified ? "browserVerified" : "browserUnverified"
      } else if (tool.skillDir) {
        const opts = companionSkillOptions(props)
        const skill =
          choice.kind === "enable" && tool.skillInfo?.status === "ready"
            ? await enableInstalledSkill(opts, tool.name, tool.skillDir, tool.skillInfo.id, signal)
            : await importInstalledSkill(opts, tool.name, tool.skillDir, signal)
        signal.throwIfAborted()
        if (skill.status === "ready") onSkillsChanged(skill.id, skill.enabled)
        else result = "notEnabled"
      }
    } catch (error) {
      result =
        error instanceof PreviewError
          ? error.reason
          : error instanceof Error && error.message === "busy"
            ? "busy"
            : "failure"
    } finally {
      if (pending.current === request) {
        const next = await inspectCompanions({ config, home, osHome }).catch(() => null)
        if (pending.current === request) {
          if (next) setRows(next)
          if (
            result === "installed" &&
            !next?.some((row) => row.name === tool.name && row.available)
          )
            result = "pathMissing"
          setProgress(undefined)
          setMessage(t(signal.aborted ? "cancelled" : result))
          setIndex(0)
          pending.current = null
        }
      }
    }
  }
  const back = () => {
    if (pending.current) {
      pending.current.abort()
      return
    }
    if (decision) {
      setDecision(undefined)
      return
    }
    if (tool && !initial) {
      setSelected(undefined)
      setMessage("")
      setIndex(0)
      return
    }
    onClose()
  }
  useListPanelInput({
    onCancel: back,
    onKey: (input, key) => {
      if (pending.current) {
        if (key.escape || (key.ctrl && input === "c")) pending.current.abort()
        return true
      }
      if (decision) {
        if (key.escape || input === "n") setDecision(undefined)
        else if (!key.ctrl && !key.meta && input.toLowerCase() === "y") void execute(decision)
        return true
      }
      if (key.ctrl && input === "r") {
        setMessage("")
        refresh()
        return true
      }
    },
    onSelect: () => {
      if (!tool) {
        const row = filtered[index]
        if (!row) return
        setSelected(row.name)
        setIndex(0)
        return
      }
      const selectedChoice = options[index]
      if (selectedChoice?.kind === "refresh") {
        setMessage("")
        refresh()
      } else setDecision(selectedChoice)
    },
    onNavigate: moveBy,
    filter: tool
      ? undefined
      : {
          query,
          onQueryChange: (value) => {
            setQuery(value)
            setIndex(0)
          },
        },
  })

  if (progress)
    return (
      <Box flexDirection="column" width={width}>
        {progress.installing ? (
          <BackendInstall
            install={{ ...progress, status: "running", ownership: "user-managed" }}
            maxRows={maxRows}
          />
        ) : (
          <Text color={theme.accent}>{t("running", { name: progress.display })}</Text>
        )}
        <OverlayFooter hint={t("cancel")} />
      </Box>
    )
  if (tool && decision) {
    const setup =
      decision.kind === "command" &&
      decision.method.kind === "configure" &&
      tool.name === "terminal-browser"
    const initialPreview = decision.kind === "preview" && !tool.setupReady
    return (
      <Box flexDirection="column" width={width}>
        <Text bold color={theme.accent}>
          {t("review", { name: tool.name })}
        </Text>
        <Text>{title(decision)}</Text>
        {decision.kind === "command" && (
          <>
            <Text>{tool.docsUrl}</Text>
            <Text color={theme.warning}>{t("installPrompt")}</Text>
            {decision.method.kind === "script" && <Text color={theme.warning}>{t("script")}</Text>}
            {setup && <Text>{t("setup")}</Text>}
            {tool.name === "agent-browser" && decision.method.kind === "configure" && (
              <Text>{t("download")}</Text>
            )}
          </>
        )}
        {decision.kind === "preview" && (
          <>
            <Text>
              {["terminal-browser", ...previewArgs(JSON.stringify(decision.plan.target))].join(" ")}
            </Text>
            <Text>{t("launchWarning")}</Text>
            {props.agentPreview && <Text>{t(bind ? "agentWarning" : "agentManual")}</Text>}
            {initialPreview && <Text color={theme.warning}>{t("firstRun")}</Text>}
          </>
        )}
        {(initialPreview || setup) && tool.conflicts?.length ? (
          <Text color={theme.warning}>
            {t("conflicts", { paths: tool.conflicts.map(clean).join(", ") })}
          </Text>
        ) : null}
        {decision.kind === "launch" && (
          <>
            <Text>{[tool.name, ...browserCheckArgs].join(" ")}</Text>
            <Text>{t("browserWarning")}</Text>
          </>
        )}
        {(decision.kind === "enable" || decision.kind === "import") && (
          <>
            <Text>
              {t("skillSource", { path: clean(tool.skillInfo?.dir ?? tool.skillDir ?? "") })}
            </Text>
            <Text>{t(decision.kind === "enable" ? "enablePrompt" : "importPrompt")}</Text>
          </>
        )}
        <OverlayFooter hint={t("answer")} />
      </Box>
    )
  }

  const summary = (row: CompanionRow) => {
    const minimum = requirement(row.name)?.minVersion
    return [
      row.name,
      row.available ? (row.version ?? t("versionUnknown")) : t("missing"),
      minimum && t("minimum", { version: minimum }),
      row.available &&
        row.version &&
        !satisfiesMinVersion(row.version, minimum) &&
        t("dependencies.outdated"),
      row.compatibility && t("levels." + row.compatibility.level),
      row.skill && t("skills." + row.skill),
    ]
      .filter(Boolean)
      .join(" · ")
  }
  return (
    <FilterableListPanel<CompanionRow | Choice>
      width={width}
      header={
        <Box flexDirection="column">
          <Text color={theme.accent} bold>
            {tool ? summary(tool) : t("title")}
          </Text>
          {message && <Text>{message}</Text>}
          {tool && (
            <>
              {tool.compatibility && <Text>{t("reasons." + tool.compatibility.reason)}</Text>}
              {tool.compatibility && !tool.compatibility.split && <Text>{t("manual")}</Text>}
              {tool.compatibility && tool.available && (
                <Text>{t(tool.setupReady ? "setupReady" : "setupNeeded")}</Text>
              )}
              {tool.name === "agent-browser" && (
                <Text>
                  {[
                    t("automation"),
                    t(browserReady ? "browserVerified" : "browserUnverified"),
                  ].join(" · ")}
                </Text>
              )}
              {tool.name === "gh" && <Text>{t("auth")}</Text>}
              <Text color={theme.muted}>{t("docs", { url: tool.docsUrl })}</Text>
            </>
          )}
        </Box>
      }
      items={list}
      filter={tool ? undefined : { query, placeholder: t("filter") }}
      emptyMessage={message ? t("retry") : t("check")}
      totalCount={tool ? options.length : visible.length}
      selectedIndex={index}
      window={windowList(list.length, index, Math.max(1, maxRows - 5))}
      renderItem={(entry, _i, chosen) => (
        <Text color={chosen ? theme.accent : undefined} bold={chosen}>
          {chosen ? "› " : "  "}
          {"name" in entry ? summary(entry) : title(entry)}
        </Text>
      )}
      footerHints={t(tool ? "actionKeys" : "keys")}
    />
  )
}
