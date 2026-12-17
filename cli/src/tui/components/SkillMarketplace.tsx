import React, { useEffect, useRef, useState } from "react"
import { Box, Text, type DOMElement } from "ink"
import type { MarketplaceItem } from "@/lib/skills/marketplace-types"
import { bundledRegistryItems } from "@/lib/skills/registry-catalog"
import { buildSkillsShFileTree } from "@/lib/skills/skillssh-install"
import type { SkillScanDeps } from "../../skill/discover-skills"
import { enableInstalledSkill, importInstalledSkill } from "../../skill/installed-skill"
import {
  resolveSkillSource,
  reviewSkill,
  searchSkills,
  SkillMarketError,
  type SkillReview,
} from "../../skill/marketplace"
import {
  existingSkill,
  installReviewedSkill,
  type ExistingSkill,
} from "../../skill/marketplace-install"
import { useCliTranslations } from "../i18n"
import { usePanelClick } from "../input/use-panel-click"
import { useScreenReader } from "../render/context"
import { sanitizeTerminalText } from "../render/terminal-block"
import { fuzzyFilter } from "../runtime/fuzzy-filter"
import { useTheme } from "../theme/context"
import {
  FilterableListPanel,
  listPanelBorderRows,
  useListPanelCursor,
  useListPanelInput,
} from "./FilterableListPanel"
import { windowList } from "./list-window"
import { ConfirmOverlay } from "./overlays/ConfirmOverlay"

interface Props extends SkillScanDeps {
  width: number
  maxRows: number
  query?: string
  installRef?: string
  isActive?: boolean
  onCancel: () => void
  onChanged: (enabledId?: string) => void
}

function errorKey(error: unknown, fallback = "network") {
  return error instanceof SkillMarketError ? error.code : fallback
}

function useSearch(query: string) {
  const [attempt, retry] = useState(0)
  const [result, setResult] = useState<{
    query: string
    attempt: number
    items: MarketplaceItem[]
    error?: string
  }>()
  useEffect(() => {
    if (query.length < 2) return
    const controller = new AbortController()
    const { signal } = controller
    const timer = setTimeout(async () => {
      try {
        const items = await searchSkills(query, signal)
        if (!signal.aborted) setResult({ query, attempt, items })
      } catch (error) {
        if (!signal.aborted) setResult({ query, attempt, items: [], error: errorKey(error) })
      }
    }, 220)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [query, attempt])
  return {
    result: result?.query === query && result.attempt === attempt ? result : undefined,
    retry: () => retry((n) => n + 1),
  }
}

export function SkillMarketplace(props: Props) {
  const t = useCliTranslations("cliUiSkillMarket")
  const theme = useTheme()
  const screenReader = useScreenReader()
  const boxRef = useRef<DOMElement | null>(null)
  const [catalog] = useState(bundledRegistryItems)
  const [query, setQuery] = useState(props.query ?? "")
  const [online, setOnline] = useState(Boolean(query.trim()))
  const [picked, setPicked] = useState<MarketplaceItem>()
  const { result, retry } = useSearch(online && props.installRef === undefined ? query.trim() : "")
  const items = online
    ? (result?.items ?? [])
    : fuzzyFilter(catalog, query, (item) => [item.name, item.sourceId, item.description ?? ""])
  const { index, setIndex, moveBy } = useListPanelCursor(items.length)
  const win = windowList(items.length, index, props.maxRows)
  const handleMouse = usePanelClick({
    boxRef,
    headerRows: 2,
    borderRows: listPanelBorderRows(screenReader),
    hasAboveMore: win.above > 0,
    visibleCount: win.end - win.start,
    onPick: (offset) => {
      setIndex(win.start + offset)
      setPicked(items[win.start + offset])
    },
    onWheel: (dir) => moveBy(dir === "up" ? -1 : 1),
  })
  const reviewing = !!picked || props.installRef !== undefined
  useListPanelInput({
    isActive: props.isActive !== false && !reviewing,
    handleMouse,
    onKey: (_, key) => {
      if (!key.tab) return
      setOnline(!online)
      setIndex(0)
      return true
    },
    pageSize: props.maxRows,
    onNavigate: moveBy,
    onSelect: () => (online && result?.error ? retry() : setPicked(items[index])),
    onCancel: props.onCancel,
    filter: {
      query,
      onQueryChange: (next) => {
        setQuery(next)
        setIndex(0)
      },
    },
  })
  if (reviewing)
    return (
      <SkillInstall
        {...props}
        item={picked}
        onCancel={picked ? () => setPicked(undefined) : props.onCancel}
      />
    )
  const empty = !online
    ? "none"
    : query.trim().length < 2
      ? "short"
      : !result
        ? "loading"
        : result.error
          ? `errors.${result.error}`
          : "none"
  return (
    <FilterableListPanel
      boxRef={boxRef}
      width={props.width}
      header={
        <Text bold wrap="truncate-end">
          {t("title")} · {t(online ? "search" : "registry")}
        </Text>
      }
      filter={{ query: sanitizeTerminalText(query), placeholder: t(online ? "search" : "filter") }}
      window={win}
      items={items}
      selectedIndex={index}
      renderItem={(item, row, selected) => (
        <Text
          key={row}
          color={selected ? theme.accent : undefined}
          bold={selected}
          wrap="truncate-end"
        >
          {selected ? "❯ " : "  "}
          {sanitizeTerminalText(item.name).replaceAll("\n", " ")}
          <Text color={theme.muted}> · {item.sourceId}</Text>
        </Text>
      )}
      emptyMessage={t(empty)}
      footerHints={t(online && result?.error ? "retry" : "hints")}
    />
  )
}

type Translate = ReturnType<typeof useCliTranslations>
function previewBody(review: SkillReview, t: Translate) {
  const { files, risk, item } = review
  const bytes = new Map(files.map((f) => [f.path, Buffer.byteLength(f.contents)]))
  return sanitizeTerminalText(
    [
      t("source", { source: item.rawSkillUrl ?? item.sourceId }),
      t("audit", { risk: t(`risk.${risk}`) }),
      ...(risk === "critical" || risk === "high" ? [t("warning")] : []),
      t("digest", { hash: review.hash }),
      t("unverified"),
      ...(item.source === "registry" ? [t("single")] : []),
      ...review.warnings,
      t("files", { count: files.length }),
      ...buildSkillsShFileTree(files).map((file) => `${file.path} · ${bytes.get(file.path)} B`),
      "",
      files.find((file) => file.path === "SKILL.md")!.contents,
    ].join("\n")
  )
}

type Snapshot = { review: SkillReview; previous: ExistingSkill | null }
type Phase = "review" | "preview" | "replace" | "installing" | "enable" | "enabled"
type Failed = { key: string; dir?: string; retry?: () => void }

/** The two entry points use one review. Only explicit confirmations write to
 * disk and enable the imported skill. Import retries retain the approved bytes. */
function SkillInstall(props: Props & { item?: MarketplaceItem }) {
  const { home, item, installRef, onCancel, onChanged, width, maxRows, isActive = true } = props
  const t = useCliTranslations("cliUiSkillMarket")
  const theme = useTheme()
  const [snapshot, setSnapshot] = useState<Snapshot>()
  const [phase, setPhase] = useState<Phase>("review")
  const [failure, setFailure] = useState<Failed>()
  const [attempt, setAttempt] = useState(0)
  const mutation = useRef<AbortController | null>(null)
  function refresh() {
    setFailure(undefined)
    setPhase("review")
    setAttempt((n) => n + 1)
  }
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    async function load() {
      let fallback = "network"
      try {
        const review = await reviewSkill(item ?? resolveSkillSource(installRef ?? ""), signal)
        signal.throwIfAborted()
        fallback = "unsafe"
        const previous = await existingSkill(home, review.slug)
        if (!signal.aborted) {
          setSnapshot({ review, previous })
          setPhase("preview")
        }
      } catch (error) {
        const key = errorKey(error, fallback)
        if (!signal.aborted) setFailure({ key, retry: key === "badRef" ? undefined : refresh })
      }
    }
    void load()
    return () => {
      controller.abort()
      mutation.current?.abort()
    }
  }, [home, item, installRef, attempt])

  const [ready, setReady] = useState<{ dir: string; id: string }>()
  async function commit(action: "write" | "import" | "enable", dir?: string) {
    if (!snapshot || mutation.current) return
    const { review, previous } = snapshot
    const { slug, hash } = review
    const controller = new AbortController()
    mutation.current = controller
    const { signal } = controller
    setFailure(undefined)
    setPhase("installing")
    try {
      if (action === "write") {
        dir = await installReviewedSkill(home, review, previous, signal)
        action = "import"
      }
      signal.throwIfAborted()
      const current = await existingSkill(home, slug)
      if (!dir || current?.dir !== dir || current.hash !== hash)
        throw new SkillMarketError("changed")
      const result =
        action === "enable" && ready
          ? await enableInstalledSkill(props, slug, dir, ready.id, signal)
          : await importInstalledSkill(props, slug, dir, signal, {
              marketplaceHash: hash,
              marketplaceSkillId: review.item.sourceId,
            })
      signal.throwIfAborted()
      if (result.status !== "ready") {
        setFailure({ key: result.status, dir: result.dir, retry: () => commit("import", dir) })
        return
      }
      // Keep the reviewed installation path for the next digest check. The
      // winning scan root may name the same folder via a different alias.
      setReady({ dir, id: result.id })
      setPhase(result.enabled ? "enabled" : "enable")
      if (action === "enable" && result.enabled) onChanged(result.id)
    } catch (error) {
      if (!signal.aborted) {
        const key = errorKey(error, action)
        const retry = key === "changed" || action === "write" ? refresh : () => commit(action, dir)
        setFailure({ key, retry })
      }
    } finally {
      mutation.current = null
      if (action === "import") onChanged()
    }
  }
  const confirming = !failure && (phase === "preview" || phase === "replace" || phase === "enable")
  useListPanelInput({
    isActive: isActive && !confirming,
    onCancel,
    onSelect: failure ? (failure.retry ?? onCancel) : phase === "enabled" ? onCancel : undefined,
  })
  if (!isActive) return null
  if (confirming && snapshot) {
    const { review, previous } = snapshot
    const shared = { format: "text" as const, columns: width, viewportRows: maxRows + 4, onCancel }
    if (phase === "enable" && ready)
      return (
        <ConfirmOverlay
          {...shared}
          key={phase}
          title={t("enable", { name: review.slug })}
          body={sanitizeTerminalText(`${t("installed", { dir: ready.dir })}\n${t("ready")}`)}
          onConfirm={() => void commit("enable", ready.dir)}
        />
      )
    if (phase === "replace" && previous)
      return (
        <ConfirmOverlay
          {...shared}
          key={phase}
          title={t("replace")}
          body={sanitizeTerminalText(
            [
              t("before", { source: `${previous.dir} · ${previous.hash}` }),
              t("after", {
                source: `${review.item.rawSkillUrl ?? review.item.sourceId} · ${review.hash}`,
              }),
              t("replaceBody", { dir: previous.dir }),
            ].join("\n")
          )}
          onConfirm={() => void commit("write")}
        />
      )
    return (
      <ConfirmOverlay
        {...shared}
        key={phase}
        title={t("preview", { name: review.slug })}
        body={previewBody(review, t)}
        onConfirm={() => (previous ? setPhase("replace") : void commit("write"))}
      />
    )
  }
  return (
    <Box flexDirection="column" width={width}>
      <Text bold>{t("title")}</Text>
      <Text color={failure ? theme.warning : undefined}>
        {failure
          ? sanitizeTerminalText(t(`errors.${failure.key}`, { dir: failure.dir ?? "" }))
          : t(phase, { name: snapshot?.review.slug ?? "" })}
      </Text>
      <Text color={theme.muted}>
        {t(failure?.retry ? "retry" : failure || phase === "enabled" ? "close" : "cancel")}
      </Text>
    </Box>
  )
}
