/**
 * Shared locale × terminal-size probe harness for real-Ink layout tests
 * (`real-ink-*-probe.tsx`). Renders a component under `CliI18nProvider` across
 * every `(locale, [columns, rows])` pair and emits the JSON frame list to
 * stdout so `real-ink-layout.test.ts` can assert width/height budgets.
 */
import React from "react"
import { renderToString } from "ink"

import { CliI18nProvider, type CliLocale } from "../i18n"

export const noop = (): void => {}

export const DEFAULT_PROBE_LOCALES = ["en", "zh-CN"] as const

export const DEFAULT_PROBE_SIZES = [
  [80, 24],
  [120, 40],
] as const

export interface LocaleMatrixContext {
  locale: CliLocale
  columns: number
  rows: number
}

export interface LocaleMatrixFrame {
  columns: number
  rows: number
  locale: CliLocale
  frame: string
}

export interface LocaleMatrixOptions {
  locales?: readonly CliLocale[]
  sizes?: readonly (readonly [number, number])[]
}

export function renderLocaleMatrix(
  renderElement: (ctx: LocaleMatrixContext) => React.ReactElement,
  options: LocaleMatrixOptions = {}
): LocaleMatrixFrame[] {
  const locales = options.locales ?? DEFAULT_PROBE_LOCALES
  const sizes = options.sizes ?? DEFAULT_PROBE_SIZES
  return locales.flatMap((locale) =>
    sizes.map(([columns, rows]) => ({
      columns,
      rows,
      locale,
      frame: renderToString(
        <CliI18nProvider locale={locale}>
          {renderElement({ locale, columns, rows })}
        </CliI18nProvider>,
        { columns }
      ),
    }))
  )
}

export function emitLocaleMatrix(
  renderElement: (ctx: LocaleMatrixContext) => React.ReactElement,
  options?: LocaleMatrixOptions,
  write: (chunk: string) => unknown = (chunk) => process.stdout.write(chunk)
): LocaleMatrixFrame[] {
  const frames = renderLocaleMatrix(renderElement, options)
  write(JSON.stringify(frames))
  return frames
}
