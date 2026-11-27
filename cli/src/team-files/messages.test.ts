/**
 * @jest-environment node
 */
import path from "node:path"

import en from "@/i18n/messages/en/cliFiles.json"
import zh from "@/i18n/messages/zh-CN/cliFiles.json"

import { resolveCliLocale, teamFilesMessages } from "./messages"

const HOME = "/home/u/.cognia"
const CONFIG = path.join(HOME, "config.json")

function keys(tree: object, prefix = ""): string[] {
  return Object.entries(tree).flatMap(([key, value]) =>
    typeof value === "object" && value !== null
      ? keys(value as object, `${prefix}${key}.`)
      : [`${prefix}${key}`]
  )
}

describe("resolveCliLocale", () => {
  it("takes COGNIA_LOCALE first, in any case", () => {
    expect(resolveCliLocale({ COGNIA_LOCALE: "ZH-cn" }, HOME, () => null)).toBe("zh-CN")
    expect(resolveCliLocale({ COGNIA_LOCALE: "en" }, HOME, () => '{"locale":"zh-CN"}')).toBe("en")
  })

  it("falls back to the user config's locale, then English", () => {
    const read = (file: string) => (file === CONFIG ? '{"locale":"zh-CN"}' : null)
    expect(resolveCliLocale({}, HOME, read)).toBe("zh-CN")
    expect(resolveCliLocale({ COGNIA_LOCALE: "fr" }, HOME, () => null)).toBe("en")
  })

  it("reads a broken or foreign config as English", () => {
    expect(resolveCliLocale({}, HOME, () => "{not json")).toBe("en")
    expect(resolveCliLocale({}, HOME, () => '{"locale":"de"}')).toBe("en")
  })
})

describe("teamFilesMessages", () => {
  it("speaks both locales with the same keys and placeholders", () => {
    expect(keys(zh).sort()).toEqual(keys(en).sort())
    const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort()
    const lookup = (tree: object, key: string) =>
      key.split(".").reduce<unknown>((node, part) => (node as Record<string, unknown>)[part], tree)
    for (const key of keys(en)) {
      expect([key, placeholders(lookup(zh, key) as string)]).toEqual([
        key,
        placeholders(lookup(en, key) as string),
      ])
    }
  })

  it("interpolates parameters", () => {
    expect(teamFilesMessages("en")("upload.unchanged", { location: "team:D/a.txt" })).toBe(
      "unchanged  team:D/a.txt"
    )
    expect(teamFilesMessages("zh-CN")("notFound.file", { location: "team:D/a.txt" })).toBe(
      "team:D/a.txt 没有文件"
    )
  })
})
