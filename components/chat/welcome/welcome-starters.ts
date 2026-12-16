"use client"

/**
 * The welcome's starter suggestions (ADR-0270 §6, amendment A4): the built-in
 * coding and general sets plus what the active modules contribute through
 * their UI manifests' `welcomeStarters`, in row order for the conversation's
 * context (`lib/chat/welcome-starters.ts`). An `experimental` module adds
 * nothing (`activeUiModules`). A starter that names a setting is left out
 * while it reads `false`; the caller reads those settings, since this file
 * does not touch the settings store.
 */

import { useMemo } from "react"
import { useTranslations } from "next-intl"
import {
  CodeIcon,
  FileTextIcon,
  FolderTreeIcon,
  LayersIcon,
  ListChecksIcon,
  PenLineIcon,
  SearchIcon,
  TerminalIcon,
  type LucideIcon,
} from "lucide-react"

import type { StarterSample } from "@/components/chat/empty-state"
import { activeUiModules } from "@/components/modules/registry"
import { orderWelcomeStarters, type WelcomeStarterCandidate } from "@/lib/chat/welcome-starters"
import { resolveLucideIcon } from "@/lib/icons/lucide-catalog"
import type { UiModuleManifest } from "@/lib/modules/manifest-types"

/**
 * The coding starters. Each one drives a shell in the working directory ("list
 * the files", `git diff`, "run the tests"), so they are offered only where the
 * conversation has one; elsewhere each is a prompt guaranteed to fail.
 */
export const CODING_STARTERS = [
  { id: "explore", icon: FolderTreeIcon, order: 10 },
  { id: "review", icon: CodeIcon, order: 20 },
  { id: "draft", icon: FileTextIcon, order: 30 },
  { id: "tests", icon: TerminalIcon, order: 40 },
] as const satisfies readonly { id: string; icon: LucideIcon; order: number }[]

/**
 * The general starters, for a conversation with no working directory: draft a
 * document, organise material, research, plan (ADR-0270 §6).
 */
export const GENERAL_STARTERS = [
  { id: "write", icon: PenLineIcon, order: 10 },
  { id: "organize", icon: LayersIcon, order: 20 },
  { id: "research", icon: SearchIcon, order: 30 },
  { id: "plan", icon: ListChecksIcon, order: 40 },
] as const satisfies readonly { id: string; icon: LucideIcon; order: number }[]

/** A starter before translation: its icon and its full i18n keys. */
interface StarterSource {
  key: string
  icon: LucideIcon
  title: string
  prompt: string
}

function builtInCandidates(): WelcomeStarterCandidate<StarterSource>[] {
  const of = (
    set: typeof CODING_STARTERS | typeof GENERAL_STARTERS,
    context: "workspace" | "general"
  ) =>
    set.map(({ id, icon, order }) => ({
      context,
      order,
      builtIn: true,
      value: {
        key: id,
        icon,
        title: `chat.empty.samples.${id}Title`,
        prompt: `chat.empty.samples.${id}Prompt`,
      },
    }))
  return [...of(CODING_STARTERS, "workspace"), ...of(GENERAL_STARTERS, "general")]
}

/**
 * The modules' starters, in module id order and then manifest order, keyed
 * `<module>:<id>`. The module gate checks every icon against the catalog, so
 * one it cannot draw means the registry came from a tree the gate never saw.
 */
export function moduleWelcomeStarterCandidates(
  modules: readonly UiModuleManifest[] = activeUiModules()
): WelcomeStarterCandidate<StarterSource>[] {
  return [...modules]
    .sort((a, b) => a.id.localeCompare(b.id))
    .flatMap((manifest) =>
      (manifest.welcomeStarters ?? []).map((starter) => {
        const icon = resolveLucideIcon(starter.icon)
        if (!icon)
          throw new Error(
            `components/${manifest.id}/module.ui.ts: welcome starter "${starter.id}" names icon "${starter.icon}", which the Lucide catalog cannot draw`
          )
        return {
          context: starter.context,
          order: starter.order,
          builtIn: false,
          ...(starter.setting !== undefined ? { setting: starter.setting } : {}),
          value: {
            key: `${manifest.id}:${starter.id}`,
            icon,
            title: starter.title,
            prompt: starter.prompt,
          },
        }
      })
    )
}

/** The settings the active modules' starters depend on, each once, sorted. */
export function welcomeStarterSettingPaths(
  modules: readonly UiModuleManifest[] = activeUiModules()
): string[] {
  const paths = new Set<string>()
  for (const manifest of modules)
    for (const starter of manifest.welcomeStarters ?? [])
      if (starter.setting !== undefined) paths.add(starter.setting)
  return [...paths].sort()
}

/**
 * Every starter for a conversation with (`workspaceAvailable`) or without a
 * working directory, translated, in row order, leaving out those whose setting
 * is in `settingsOff` (`settingReadsOff` over `welcomeStarterSettingPaths`).
 * The welcome shows the first four; the composer's typewriter hints fall back
 * to the same list.
 */
export function useWelcomeStarters(
  workspaceAvailable: boolean,
  settingsOff: readonly string[] = NO_SETTINGS_OFF,
  /** Test seam: the manifests to read instead of the active registry. */
  modules?: readonly UiModuleManifest[]
): StarterSample[] {
  const t = useTranslations()
  return useMemo(
    () =>
      orderWelcomeStarters(
        [...builtInCandidates(), ...moduleWelcomeStarterCandidates(modules)],
        workspaceAvailable,
        settingsOff
      ).map(({ key, icon, title, prompt }) => ({
        key,
        icon,
        title: t(title),
        prompt: t(prompt),
      })),
    [modules, settingsOff, t, workspaceAvailable]
  )
}

const NO_SETTINGS_OFF: readonly string[] = []
