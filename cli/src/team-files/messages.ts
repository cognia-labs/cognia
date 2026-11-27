/**
 * The `files` command's messages (ADR-0262), in English or Chinese.
 *
 * The split sources `i18n/messages/{en,zh-CN}/cliFiles.json` are imported
 * directly, as the TUI does for its own namespaces, so a command that prints
 * a few lines does not load every namespace. The locale is the CLI's own:
 * `COGNIA_LOCALE`, else `locale` in the user config, else English.
 */

import fs from "node:fs"

import enMessages from "@/i18n/messages/en/cliFiles.json"
import zhMessages from "@/i18n/messages/zh-CN/cliFiles.json"
import {
  createMessageResolver,
  type HeadlessLocale,
  type MessageResolver,
} from "@/lib/headless/i18n"

import { userConfigPath } from "../config/load"

function parseLocale(value: unknown): HeadlessLocale | null {
  if (typeof value !== "string") return null
  const normalized = value.trim().toLowerCase()
  if (normalized === "en") return "en"
  if (normalized === "zh-cn") return "zh-CN"
  return null
}

/** The locale this CLI speaks in. A config file that cannot be read means English. */
export function resolveCliLocale(
  env: Record<string, string | undefined>,
  home: string,
  readFile: (file: string) => string | null = readIfPresent
): HeadlessLocale {
  const fromEnv = parseLocale(env.COGNIA_LOCALE)
  if (fromEnv) return fromEnv
  const raw = readFile(userConfigPath(home))
  if (!raw) return "en"
  try {
    const parsed = JSON.parse(raw) as { locale?: unknown }
    return parseLocale(parsed?.locale) ?? "en"
  } catch {
    return "en"
  }
}

function readIfPresent(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8")
  } catch {
    return null
  }
}

/** The `files` messages for `locale`; keys are relative to `cliFiles`. */
export function teamFilesMessages(locale: HeadlessLocale): MessageResolver {
  return createMessageResolver(locale === "zh-CN" ? zhMessages : enMessages)
}
