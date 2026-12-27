"use client"

/**
 * Settings → Source Control. Currently hosts the AI commit-message generation
 * preferences (enable, Conventional Commits constraint, custom instructions).
 * Future git panel preferences land here too.
 */

import { useTranslations } from "next-intl"
import { GitBranchIcon, RotateCcwIcon, SlidersHorizontalIcon } from "lucide-react"
import { useSettingsStore } from "@/stores/settings"
import {
  DEFAULT_GIT_SETTINGS,
  type GitAiFeatureSettings,
  type GitCommitAiSettings,
  type GitCommitAiSource,
} from "@cognia/plugin-contract/types/git/index"
import {
  AUTO_FETCH_INTERVAL_MAX,
  AUTO_FETCH_INTERVAL_MIN,
  clampAutoFetchInterval,
  type BranchSortMode,
  type DiffViewMode,
  type PostCommitAction,
  type TimelineDefaultView,
} from "@/lib/git/panel-prefs"
import { useSourceControlPrefs } from "@/hooks/git/use-source-control-prefs"
import { ModelField } from "@/components/shared/model-field"
import { SettingsCard } from "../common/settings-section"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { Separator } from "@/components/ui/separator"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { Input } from "@/components/ui/input"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"

/** The model one AI feature runs on, saved with its provider. */
function AiModelField({
  id,
  label,
  emptyLabel,
  value,
  onChange,
}: {
  id: string
  label: string
  emptyLabel: string
  value: { providerOverride?: string; model?: string }
  onChange: (patch: { providerOverride: string | undefined; model: string | undefined }) => void
}) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <ModelField
        id={id}
        testId={id}
        label={label}
        provider={value.providerOverride}
        model={value.model}
        emptyLabel={emptyLabel}
        onChange={(choice) =>
          onChange({ providerOverride: choice?.providerId, model: choice?.modelId })
        }
      />
    </div>
  )
}

/**
 * A diff-oriented AI feature block (per-hunk review / change explanation):
 * enable switch + custom instructions + model override. Module-scoped
 * (not nested in GitSection) so it isn't remounted on every render — that would
 * blur the textarea/inputs mid-typing.
 */
function AiFeatureBlock({
  idPrefix,
  heading,
  description,
  value,
  onChange,
  t,
}: {
  idPrefix: string
  heading: string
  description: string
  value: GitAiFeatureSettings
  onChange: (patch: Partial<GitAiFeatureSettings>) => void
  t: (key: string) => string
}) {
  return (
    <section className="space-y-4">
      <div className="flex items-center justify-between gap-4">
        <div className="space-y-0.5">
          <Label htmlFor={`${idPrefix}-enable`}>{heading}</Label>
          <p className="text-sm text-muted-foreground">{description}</p>
        </div>
        <Switch
          id={`${idPrefix}-enable`}
          aria-label={heading}
          checked={value.enabled}
          onCheckedChange={(v) => onChange({ enabled: v })}
        />
      </div>

      {value.enabled && (
        <div className="space-y-4 rounded-md border p-3">
          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-instructions`}>
              {t("aiFeature.customInstructions.heading")}
            </Label>
            <Textarea
              id={`${idPrefix}-instructions`}
              rows={2}
              value={value.customInstructions ?? ""}
              placeholder={t("aiFeature.customInstructions.placeholder")}
              onChange={(e) => onChange({ customInstructions: e.target.value || undefined })}
              className="resize-none text-sm"
            />
          </div>
          <AiModelField
            id={`${idPrefix}-model`}
            label={t("aiFeature.model.model")}
            emptyLabel={t("aiFeature.model.useDefault")}
            value={value}
            onChange={onChange}
          />
        </div>
      )}
    </section>
  )
}

/** A labeled on/off row: title + helper text left, Switch right. */
function SwitchRow({
  id,
  label,
  description,
  checked,
  onCheckedChange,
}: {
  id: string
  label: string
  description: string
  checked: boolean
  onCheckedChange: (checked: boolean) => void
}) {
  return (
    <div className="flex items-center justify-between gap-4">
      <div className="space-y-0.5">
        <Label htmlFor={id}>{label}</Label>
        <p className="text-sm text-muted-foreground">{description}</p>
      </div>
      <Switch id={id} aria-label={label} checked={checked} onCheckedChange={onCheckedChange} />
    </div>
  )
}

export function GitSection() {
  const t = useTranslations("settings.sourceControl")
  const settings = useSettingsStore((s) => s.settings)
  const save = useSettingsStore((s) => s.save)
  const {
    prefs,
    setDiffView,
    setIgnoreWhitespace,
    setCollapseUnchanged,
    setDiffWordWrap,
    setConfirmDiscard,
    setConfirmForcePush,
    setSmartCommit,
    setPostCommit,
    setPullRebase,
    setFetchPrune,
    setAutoFetch,
    setAutoFetchInterval,
    setBranchSort,
    setDefaultTimelineView,
    isDefault,
    reset,
  } = useSourceControlPrefs()

  const commitAi = settings?.gitSettings?.commitMessageAI ?? DEFAULT_GIT_SETTINGS.commitMessageAI
  const reviewAi = settings?.gitSettings?.reviewAI ??
    DEFAULT_GIT_SETTINGS.reviewAI ?? { enabled: false }
  const explainAi = settings?.gitSettings?.explainAI ??
    DEFAULT_GIT_SETTINGS.explainAI ?? { enabled: false }

  const saveCommitAi = (patch: Partial<GitCommitAiSettings>) =>
    void save({
      gitSettings: {
        ...settings?.gitSettings,
        commitMessageAI: { ...commitAi, ...patch },
      },
    })

  const saveReviewAi = (patch: Partial<GitAiFeatureSettings>) =>
    void save({
      gitSettings: {
        ...settings?.gitSettings,
        commitMessageAI: commitAi,
        reviewAI: { ...reviewAi, ...patch },
      },
    })

  const saveExplainAi = (patch: Partial<GitAiFeatureSettings>) =>
    void save({
      gitSettings: {
        ...settings?.gitSettings,
        commitMessageAI: commitAi,
        explainAI: { ...explainAi, ...patch },
      },
    })

  return (
    <>
      <SettingsCard
        icon={<GitBranchIcon className="size-5" />}
        title={t("title")}
        description={t("description")}
      >
        <section className="space-y-4">
          <div className="flex items-center justify-between gap-4">
            <div className="space-y-0.5">
              <Label htmlFor="git-ai-commit">{t("commitAi.heading")}</Label>
              <p className="text-sm text-muted-foreground">{t("commitAi.description")}</p>
            </div>
            <Switch
              id="git-ai-commit"
              aria-label={t("commitAi.heading")}
              checked={commitAi.enabled}
              onCheckedChange={(v) => saveCommitAi({ enabled: v })}
            />
          </div>

          {commitAi.enabled && (
            <div className="space-y-4 rounded-md border p-3">
              <div className="flex items-center justify-between gap-4">
                <div className="space-y-0.5">
                  <Label htmlFor="git-conventional">{t("commitAi.conventional.heading")}</Label>
                  <p className="text-sm text-muted-foreground">
                    {t("commitAi.conventional.description")}
                  </p>
                </div>
                <Switch
                  id="git-conventional"
                  aria-label={t("commitAi.conventional.heading")}
                  checked={commitAi.conventionalCommits}
                  onCheckedChange={(v) => saveCommitAi({ conventionalCommits: v })}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="git-ai-source">{t("commitAi.source.heading")}</Label>
                <Select
                  value={commitAi.source ?? "agent"}
                  onValueChange={(v) => saveCommitAi({ source: v as GitCommitAiSource })}
                >
                  <SelectTrigger id="git-ai-source" data-testid="git-ai-source">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="agent">{t("commitAi.source.agent")}</SelectItem>
                    <SelectItem value="model">{t("commitAi.source.model")}</SelectItem>
                  </SelectContent>
                </Select>
                <p className="text-xs text-muted-foreground">
                  {t(
                    (commitAi.source ?? "agent") === "agent"
                      ? "commitAi.source.agentDescription"
                      : "commitAi.source.modelDescription"
                  )}
                </p>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="git-custom-instructions">
                  {t("commitAi.customInstructions.heading")}
                </Label>
                <Textarea
                  id="git-custom-instructions"
                  rows={3}
                  value={commitAi.customInstructions ?? ""}
                  placeholder={t("commitAi.customInstructions.placeholder")}
                  onChange={(e) =>
                    saveCommitAi({ customInstructions: e.target.value || undefined })
                  }
                  className="resize-none text-sm"
                />
              </div>

              <AiModelField
                id="git-ai-model"
                label={t("commitAi.model.model")}
                emptyLabel={t("commitAi.model.useDefault")}
                value={commitAi}
                onChange={saveCommitAi}
              />
            </div>
          )}
        </section>

        <Separator />

        <AiFeatureBlock
          idPrefix="git-ai-review"
          heading={t("reviewAi.heading")}
          description={t("reviewAi.description")}
          value={reviewAi}
          onChange={saveReviewAi}
          t={t}
        />

        <Separator />

        <AiFeatureBlock
          idPrefix="git-ai-explain"
          heading={t("explainAi.heading")}
          description={t("explainAi.description")}
          value={explainAi}
          onChange={saveExplainAi}
          t={t}
        />
      </SettingsCard>

      <SettingsCard
        icon={<SlidersHorizontalIcon className="size-5" />}
        title={t("panel.title")}
        description={t("panel.description")}
      >
        <section className="space-y-5">
          {/* Diff presentation */}
          <div className="space-y-1.5">
            <Label htmlFor="git-diff-view">{t("panel.diffView.label")}</Label>
            <Select
              value={prefs.diffView}
              onValueChange={(v) => void setDiffView(v as DiffViewMode)}
            >
              <SelectTrigger id="git-diff-view" data-testid="git-diff-view">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="sideBySide">{t("panel.diffView.sideBySide")}</SelectItem>
                <SelectItem value="inline">{t("panel.diffView.inline")}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <SwitchRow
            id="git-ignore-whitespace"
            label={t("panel.ignoreWhitespace.label")}
            description={t("panel.ignoreWhitespace.description")}
            checked={prefs.ignoreWhitespace}
            onCheckedChange={(v) => void setIgnoreWhitespace(v)}
          />
          <SwitchRow
            id="git-collapse-unchanged"
            label={t("panel.collapseUnchanged.label")}
            description={t("panel.collapseUnchanged.description")}
            checked={prefs.collapseUnchanged}
            onCheckedChange={(v) => void setCollapseUnchanged(v)}
          />
          <SwitchRow
            id="git-diff-word-wrap"
            label={t("panel.diffWordWrap.label")}
            description={t("panel.diffWordWrap.description")}
            checked={prefs.diffWordWrap}
            onCheckedChange={(v) => void setDiffWordWrap(v)}
          />

          <Separator />

          {/* Guardrails */}
          <SwitchRow
            id="git-confirm-discard"
            label={t("panel.confirmDiscard.label")}
            description={t("panel.confirmDiscard.description")}
            checked={prefs.confirmDiscard}
            onCheckedChange={(v) => void setConfirmDiscard(v)}
          />
          <SwitchRow
            id="git-confirm-force-push"
            label={t("panel.confirmForcePush.label")}
            description={t("panel.confirmForcePush.description")}
            checked={prefs.confirmForcePush}
            onCheckedChange={(v) => void setConfirmForcePush(v)}
          />

          <Separator />

          {/* Commit automation */}
          <SwitchRow
            id="git-smart-commit"
            label={t("panel.smartCommit.label")}
            description={t("panel.smartCommit.description")}
            checked={prefs.smartCommit}
            onCheckedChange={(v) => void setSmartCommit(v)}
          />
          <div className="space-y-1.5">
            <Label htmlFor="git-post-commit">{t("panel.postCommit.label")}</Label>
            <p className="text-sm text-muted-foreground">{t("panel.postCommit.description")}</p>
            <Select
              value={prefs.postCommit}
              onValueChange={(v) => void setPostCommit(v as PostCommitAction)}
            >
              <SelectTrigger id="git-post-commit" data-testid="git-post-commit">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="none">{t("panel.postCommit.none")}</SelectItem>
                <SelectItem value="push">{t("panel.postCommit.push")}</SelectItem>
                <SelectItem value="sync">{t("panel.postCommit.sync")}</SelectItem>
              </SelectContent>
            </Select>
          </div>

          <Separator />

          {/* Network defaults */}
          <SwitchRow
            id="git-pull-rebase"
            label={t("panel.pullRebase.label")}
            description={t("panel.pullRebase.description")}
            checked={prefs.pullRebase}
            onCheckedChange={(v) => void setPullRebase(v)}
          />
          <SwitchRow
            id="git-fetch-prune"
            label={t("panel.fetchPrune.label")}
            description={t("panel.fetchPrune.description")}
            checked={prefs.fetchPrune}
            onCheckedChange={(v) => void setFetchPrune(v)}
          />
          <SwitchRow
            id="git-auto-fetch"
            label={t("panel.autoFetch.label")}
            description={t("panel.autoFetch.description")}
            checked={prefs.autoFetch}
            onCheckedChange={(v) => void setAutoFetch(v)}
          />
          {prefs.autoFetch && (
            <div className="flex items-center justify-between gap-4 rounded-md border p-3">
              <Label htmlFor="git-auto-fetch-interval">{t("panel.autoFetch.interval")}</Label>
              <Input
                id="git-auto-fetch-interval"
                type="number"
                min={AUTO_FETCH_INTERVAL_MIN}
                max={AUTO_FETCH_INTERVAL_MAX}
                value={prefs.autoFetchIntervalMinutes}
                onChange={(e) =>
                  void setAutoFetchInterval(clampAutoFetchInterval(e.target.valueAsNumber))
                }
                className="w-24"
                data-testid="git-auto-fetch-interval"
              />
            </div>
          )}

          <Separator />

          {/* List / history */}
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="git-branch-sort">{t("panel.branchSort.label")}</Label>
              <Select
                value={prefs.branchSort}
                onValueChange={(v) => void setBranchSort(v as BranchSortMode)}
              >
                <SelectTrigger id="git-branch-sort" data-testid="git-branch-sort">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="default">{t("panel.branchSort.default")}</SelectItem>
                  <SelectItem value="name">{t("panel.branchSort.name")}</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="git-timeline-view">{t("panel.timelineView.label")}</Label>
              <Select
                value={prefs.defaultTimelineView}
                onValueChange={(v) => void setDefaultTimelineView(v as TimelineDefaultView)}
              >
                <SelectTrigger id="git-timeline-view" data-testid="git-timeline-view">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="list">{t("panel.timelineView.list")}</SelectItem>
                  <SelectItem value="graph">{t("panel.timelineView.graph")}</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          <Separator />

          <Button
            variant="ghost"
            size="sm"
            className="justify-center"
            disabled={isDefault}
            onClick={() => void reset()}
            data-testid="git-panel-reset"
          >
            <RotateCcwIcon className="size-3.5" />
            {t("panel.reset")}
          </Button>
        </section>
      </SettingsCard>
    </>
  )
}
