/**
 * Every public document renders with a scoped message catalog
 * (`i18n/route-messages.ts`), not the full one. A component on such a page
 * that asks for a namespace its scope lacks prints raw message keys instead
 * of text, and nothing else would notice: the full catalog every test loads
 * has every key.
 *
 * So, for each page under `app/(public)`, this walks the static imports of
 * the page and everything mounted around it (the root layout, the public
 * layout, the public error boundary) with the public entry closure gate's own
 * walker, collects every `useTranslations` / `getTranslations` namespace in
 * those files, and requires each to exist in the route's scope in both
 * locales. A call without a namespace, or with one that is not a string
 * literal, cannot be checked and fails. Code behind `import()` loads later and
 * brings its own catalog (the share viewer's payload mounts under a
 * full-catalog gate), so it is not part of the walk.
 */

import { execFileSync } from "node:child_process"
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import type { AbstractIntlMessages } from "next-intl"
import { locales } from "./config"
import { loadRouteMessages, routeMessageScope } from "./route-messages"

const REPO = path.resolve(__dirname, "..")
const PUBLIC_GROUP = "app/(public)"
const AROUND_EVERY_PAGE = [
  "app/layout.tsx",
  `${PUBLIC_GROUP}/layout.tsx`,
  `${PUBLIC_GROUP}/error.tsx`,
]
const GATE = "scripts/gates/check-public-entry-closure.mjs"

function publicPages(): string[] {
  const pages: string[] = []
  const visit = (dir: string) => {
    for (const entry of readdirSync(path.join(REPO, dir), { withFileTypes: true })) {
      const child = `${dir}/${entry.name}`
      if (entry.isDirectory()) visit(child)
      else if (entry.name === "page.tsx") pages.push(child)
    }
  }
  visit(PUBLIC_GROUP)
  return pages.sort()
}

const routeOf = (page: string) => page.slice(PUBLIC_GROUP.length, -"/page.tsx".length)

function closureOf(entries: string[]): string[] {
  const out = execFileSync(process.execPath, [GATE, "--closure", ...entries], {
    cwd: REPO,
    encoding: "utf8",
  })
  return (JSON.parse(out) as { files: string[] }).files.filter(
    (file) => /\.(tsx?|jsx?|mjs)$/.test(file) && !file.startsWith("node_modules/")
  )
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1")
}

type Usage = { file: string; namespace: string } | { file: string; problem: string }

/** The namespaces a file asks next-intl for, or why one cannot be checked. */
export function translationUsages(file: string, source: string): Usage[] {
  const usages: Usage[] = []
  const calls = /\b(useTranslations|getTranslations)\s*\(([^)]*)\)/g
  for (const [, fn, rawArgument] of stripComments(source).matchAll(calls)) {
    const argument = rawArgument.trim()
    const literal =
      /^(["'])([^"'`$]*)\1$/.exec(argument)?.[2] ??
      (fn === "getTranslations"
        ? /namespace\s*:\s*(["'])([^"'`$]*)\1/.exec(argument)?.[2]
        : undefined)
    if (literal !== undefined && literal !== "") usages.push({ file, namespace: literal })
    else if (argument === "" || (fn === "getTranslations" && !argument.includes("namespace"))) {
      usages.push({ file, problem: `${fn}() without a namespace reads the whole catalog` })
    } else usages.push({ file, problem: `${fn}(${argument}) is not a literal namespace` })
  }
  return usages
}

function hasNamespace(messages: AbstractIntlMessages, namespace: string): boolean {
  let node: unknown = messages
  for (const segment of namespace.split(".")) {
    if (!node || typeof node !== "object" || !(segment in node)) return false
    node = (node as Record<string, unknown>)[segment]
  }
  return Boolean(node) && typeof node === "object"
}

describe("translationUsages", () => {
  it("reads literal namespaces and refuses what it cannot check", () => {
    const source = [
      `const a = useTranslations("share.view")`,
      `const b = useTranslations('loading')`,
      `const c = await getTranslations({ locale, namespace: "errorPage" })`,
      `// useTranslations("commented.out")`,
      "const d = useTranslations()",
      "const e = useTranslations(namespace)",
      "const f = useTranslations(`workflows.${kind}`)",
      "const g = await getTranslations({ locale })",
    ].join("\n")
    expect(translationUsages("x.tsx", source)).toEqual([
      { file: "x.tsx", namespace: "share.view" },
      { file: "x.tsx", namespace: "loading" },
      { file: "x.tsx", namespace: "errorPage" },
      { file: "x.tsx", problem: "useTranslations() without a namespace reads the whole catalog" },
      { file: "x.tsx", problem: "useTranslations(namespace) is not a literal namespace" },
      { file: "x.tsx", problem: "useTranslations(`workflows.${kind}`) is not a literal namespace" },
      { file: "x.tsx", problem: "getTranslations() without a namespace reads the whole catalog" },
    ])
  })
})

describe("public document message scopes", () => {
  const pages = publicPages()

  it("finds the public documents", () => {
    expect(pages.map(routeOf)).toEqual(
      expect.arrayContaining(["/share/view", "/status", "/logto/callback", "/plugin-auth/callback"])
    )
  })

  it.each(pages)("%s holds every namespace its static imports ask for", async (page) => {
    const route = routeOf(page)
    const scope = routeMessageScope(route)
    // A public document without a scope would load the full catalog, which is
    // what the scopes exist to avoid.
    expect(scope).not.toBeNull()
    if (scope === null) return

    // Lazy components that still render inside a scoped public document (not a
    // full-catalog gate) must stay covered by that route's scope check.
    const extraScopedEntries =
      scope === "publicStatus" ? ["components/status/latency-panel.tsx"] : []
    const usages = closureOf([...AROUND_EVERY_PAGE, page, ...extraScopedEntries]).flatMap((file) =>
      translationUsages(file, readFileSync(path.join(REPO, file), "utf8"))
    )
    expect(usages.length).toBeGreaterThan(0)

    const failures: string[] = []
    for (const usage of usages) {
      if ("problem" in usage) failures.push(`${usage.file}: ${usage.problem}`)
    }
    for (const locale of locales) {
      const messages = await loadRouteMessages(scope, locale)
      for (const usage of usages) {
        if ("namespace" in usage && !hasNamespace(messages, usage.namespace)) {
          failures.push(`${usage.file}: "${usage.namespace}" is not in ${scope} (${locale})`)
        }
      }
    }
    expect([...new Set(failures)]).toEqual([])
  })

  it("app/not-found.tsx holds every namespace its static imports ask for under publicDocument", async () => {
    const usages = closureOf(["app/layout.tsx", "app/not-found.tsx"]).flatMap((file) =>
      translationUsages(file, readFileSync(path.join(REPO, file), "utf8"))
    )
    expect(usages.length).toBeGreaterThan(0)
    const failures: string[] = []
    for (const usage of usages) {
      if ("problem" in usage) failures.push(`${usage.file}: ${usage.problem}`)
    }
    for (const locale of locales) {
      const messages = await loadRouteMessages("publicDocument", locale)
      for (const usage of usages) {
        if ("namespace" in usage && !hasNamespace(messages, usage.namespace)) {
          failures.push(`${usage.file}: "${usage.namespace}" is not in publicDocument (${locale})`)
        }
      }
    }
    expect([...new Set(failures)]).toEqual([])
  })
})
