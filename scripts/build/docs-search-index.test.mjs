import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { test } from "node:test"
import { pathToFileURL } from "node:url"
import { i18n } from "../../docs/lib/i18n.ts"
import { searchIndexOptions } from "../../docs/lib/search-index.ts"

// fumadocs-core is a dependency of the docs workspace only, so resolve it from there.
const docsRequire = createRequire(new URL("../../docs/package.json", import.meta.url))
const importFromDocs = (specifier) => import(pathToFileURL(docsRequire.resolve(specifier)).href)
const { createFromSource } = await importFromDocs("fumadocs-core/search/server")
const { staticClient } = await importFromDocs("fumadocs-core/search/client/orama-static")

const pages = [
  {
    locale: "en",
    path: "sandbox.mdx",
    url: "/en/docs/sandbox",
    data: {
      title: "Sandbox runners",
      description: "Where agent tools execute.",
      structuredData: {
        headings: [{ id: "isolation", content: "Isolation" }],
        contents: [
          { heading: "isolation", content: "Runners execute agent tools inside a gVisor sandbox." },
        ],
      },
    },
  },
  {
    locale: "zh",
    path: "sandbox.mdx",
    url: "/zh/docs/sandbox",
    data: {
      title: "沙箱运行器",
      description: "智能体工具在哪里执行。",
      structuredData: {
        headings: [{ id: "isolation", content: "隔离" }],
        contents: [{ heading: "isolation", content: "运行器在 gVisor 沙箱中执行智能体工具。" }],
      },
    },
  },
]

// The slice of a Fumadocs loader that createFromSource reads.
const loader = {
  _i18n: i18n,
  getPages: () => pages,
  getPageTree: (locale) => ({
    name: "Docs",
    children: pages
      .filter((page) => page.locale === locale)
      .map((page) => ({ type: "page", name: page.data.title, url: page.url })),
  }),
}

/** The JSON that `docs/app/api/search/route.ts` pre-renders to `out/api/search`. */
async function exportIndex(options) {
  const { staticGET } = createFromSource(loader, options)
  const text = await (await staticGET()).text()
  return { json: JSON.parse(text), bytes: Buffer.byteLength(text) }
}

test("the docs search export carries no sort index and keeps every searchable entry", async () => {
  const slim = await exportIndex(searchIndexOptions)
  const full = await exportIndex(undefined)

  assert.equal(full.json.sorting.enabled, true)
  assert.deepEqual(slim.json.sorting, { enabled: false })
  assert.ok(slim.bytes < full.bytes, `slim ${slim.bytes} B should be below full ${full.bytes} B`)

  // Dropping the sort index must not touch what the client searches.
  for (const key of ["docs", "index", "internalDocumentIDStore", "language", "type", "i18n"]) {
    assert.deepEqual(slim.json[key], full.json[key], key)
  }
})

test("the static client still finds each locale's pages in the slim export", async (t) => {
  const { json } = await exportIndex(searchIndexOptions)
  const from = `https://docs.test/api/search-${process.pid}-${Date.now()}`
  const originalFetch = globalThis.fetch
  t.after(() => {
    globalThis.fetch = originalFetch
  })
  globalThis.fetch = async (url) => {
    assert.equal(String(url), from)
    return Response.json(json)
  }

  const urlsFor = async (locale, query) =>
    new Set((await staticClient({ from, locale }).search(query)).map((hit) => hit.url))

  assert.deepEqual(await urlsFor("en", "gVisor"), new Set(["/en/docs/sandbox", "/en/docs/sandbox#isolation"]))
  assert.deepEqual(await urlsFor("zh", "gVisor"), new Set(["/zh/docs/sandbox", "/zh/docs/sandbox#isolation"]))
  assert.ok((await urlsFor("zh", "沙箱")).has("/zh/docs/sandbox"))
  assert.ok((await urlsFor("en", "sandbox")).has("/en/docs/sandbox"))
})
