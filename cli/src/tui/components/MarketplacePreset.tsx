import React, { useEffect, useRef, useState } from "react"
import { Text } from "ink"
import { useCliTranslations } from "../i18n"
import { useModalInput } from "../input/input-router"
import type { MarketplaceBrowseEntry, MarketplaceBundle } from "../runtime/marketplace-filter"
import {
  reviewPluginInstall,
  installReviewedPlugin,
  type PluginDeps,
} from "../runtime/plugin-controller"
import { CompanionTools, type CompanionToolsProps } from "./CompanionTools"
import { ConfirmOverlay } from "./overlays/ConfirmOverlay"
import { DocumentViewer } from "./overlays/DocumentViewer"

type Step =
  | { kind: "summary" | "results" | "stopped" }
  | { kind: "loading" | "installing"; name: string }
  | { kind: "review"; review: Awaited<ReturnType<typeof reviewPluginInstall>> }

export function MarketplacePreset({
  preset,
  companionProps,
  entries,
  deps,
  onCancel,
  onChanged,
  columns,
  viewportRows,
}: {
  companionProps: Pick<
    CompanionToolsProps,
    "config" | "home" | "osHome" | "width" | "maxRows" | "onSkillsChanged"
  >
  preset: MarketplaceBundle
  entries: MarketplaceBrowseEntry[]
  deps: PluginDeps
  onCancel: () => void
  onChanged: (ref: string, id: string) => void
  columns?: number
  viewportRows?: number
}) {
  const t = useCliTranslations("cliUiExtensions")
  const [step, setStep] = useState<Step>({ kind: "summary" })
  const [inspectTools, setInspectTools] = useState(false)
  const [results, setResults] = useState<string[]>([])
  const active = useRef<AbortController | null>(null)
  const completed = useRef(new Set<string>())
  useEffect(
    () => () => {
      active.current?.abort()
    },
    []
  )
  const rows = [...new Set(preset.members)].map(
    (ref) => entries.find((entry) => entry.installRef === ref) ?? { name: ref, installRef: ref }
  )
  const remaining = rows.filter(
    (row) => (!row.installed || row.updatable) && !completed.current.has(row.installRef)
  )
  const missing = preset.missingPlugins
  const summary = [
    preset.id,
    preset.description,
    ...rows.map((row) =>
      row.installed
        ? t(row.updatable ? "conflict" : "installed", { name: row.name + " · " + row.installRef })
        : row.name + " · " + row.installRef
    ),
    ...(missing.length ? [t("missing", { names: missing.join(", ") })] : []),
    ...results,
  ]
    .filter(Boolean)
    .join("\n")
  const stop = () => {
    active.current?.abort()
    // Cancellation only interrupts staging. After a swap starts the installer
    // must finish updating or restoring the runtime before retry is safe.
    if (step.kind === "installing" && active.current) return
    active.current = null
    setStep({ kind: "stopped" })
  }
  const busy = step.kind === "loading" || step.kind === "installing"
  useModalInput(
    (input, key) => {
      if (key.escape || input === "q") stop()
    },
    { isActive: busy }
  )
  async function advance(
    queue: typeof remaining,
    review?: Awaited<ReturnType<typeof reviewPluginInstall>>
  ) {
    if (active.current) return
    const current = queue[0]
    if (!current) {
      setStep({ kind: "results" })
      return
    }
    const controller = new AbortController()
    active.current = controller
    const options = { ...deps, signal: controller.signal }
    const { installRef: ref, name } = current
    try {
      if (!review) {
        setStep({ kind: "loading", name })
        const next = await reviewPluginInstall(ref, options)
        if (!controller.signal.aborted) setStep({ kind: "review", review: next })
        return
      }
      setStep({ kind: "installing", name })
      const outcome = await installReviewedPlugin(ref, review.pinned, options)
      if (outcome.installed) {
        completed.current.add(ref)
        onChanged(ref, review.manifest.id)
      }
      if (!controller.signal.aborted || outcome.installed)
        setResults((prev) => [...prev, name + " · " + outcome.message])
      if (controller.signal.aborted || !outcome.installed) {
        setStep({ kind: "stopped" })
        return
      }
      active.current = null
      await advance(queue.slice(1))
    } catch (error) {
      if (controller.signal.aborted) {
        if (active.current === controller) setStep({ kind: "stopped" })
        return
      }
      setResults((prev) => [
        ...prev,
        t("reviewFailed", { name, reason: error instanceof Error ? error.message : String(error) }),
      ])
      setStep({ kind: "stopped" })
    } finally {
      if (active.current === controller) active.current = null
    }
  }
  if (step.kind === "loading" || step.kind === "installing")
    return <Text>{t(step.kind, { name: step.name })}</Text>
  if (step.kind === "review" && remaining.length) {
    const requiredTools = step.review.requiredTools
    // Keep the queue and reviewed pin mounted while the shared panel has focus.
    if (inspectTools && requiredTools?.length)
      return (
        <CompanionTools
          {...companionProps}
          requiredTools={requiredTools}
          initialTool={requiredTools.length === 1 ? requiredTools[0].name : undefined}
          onClose={() => setInspectTools(false)}
        />
      )
    return (
      <ConfirmOverlay
        key={step.review.pinned}
        title={t("member", {
          name: remaining[0].name,
          index: completed.current.size + 1,
          count: completed.current.size + remaining.length,
        })}
        onCompanions={requiredTools?.length ? () => setInspectTools(true) : undefined}
        body={step.review.body}
        format="markdown"
        onConfirm={() => void advance(remaining, step.review)}
        onCancel={stop}
        columns={columns}
        viewportRows={viewportRows}
      />
    )
  }
  if (!remaining.length || step.kind === "results")
    return (
      <DocumentViewer
        title={t("finished")}
        body={summary}
        format="text"
        columns={columns}
        viewportRows={viewportRows}
        onClose={onCancel}
      />
    )
  return (
    <ConfirmOverlay
      title={preset.name}
      format="text"
      body={[
        summary,
        step.kind === "stopped" ? t("stopped") + "\n" + t("resume") : t("reviewEach"),
      ].join("\n\n")}
      onConfirm={() => void advance(remaining)}
      onCancel={onCancel}
      columns={columns}
      viewportRows={viewportRows}
    />
  )
}
