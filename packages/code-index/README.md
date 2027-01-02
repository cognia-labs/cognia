# @cognia/code-index

An index of a repository's code for products that embed code search: symbols and Markdown sections by name and by words, and the callers, callees and impact of a symbol. It runs in a thread of its own, keeps itself up to date, and says what an answer may be missing. Why it is a package and what it will become: [ADR-0282](https://github.com/cognia-labs/cognia/blob/dev/docs/content/docs/en/adr/0282-the-code-index-becomes-a-library-others-can-embed.md).

```ts
import { openIndex } from "@cognia/code-index"

const index = openIndex({
  root: "/path/to/repository",
  database: "/path/to/cache/index.db",
  exclude: ["secrets/"],
  watch: true,
})
const { hits, coverage } = await index.search("parse config")
const { traversal } = await index.traverse(hits[0].symbol.id, { direction: "callers" })
await index.close()
```

- **What it reads.** Files git would track, by the repository's `.gitignore` files. Dot files, `node_modules` and symbolic links are never read, and neither is what `exclude` names.
- **What it claims.** `traversal.reached` holds only relations that an import, a scope or a written-down type settles. Possible ones are under `traversal.uncertain`, with the reason.
- **What may be missing.** `coverage` names files that changed and are not indexed yet, and counts those left out or read in part.
- **Languages.** TypeScript, JavaScript and Markdown. Relations between files are followed only in part for those in `PARTIAL_LANGUAGES`, Python and Rust.
- **Bundling it.** The index opens its thread's entry and its grammars by path. A host that bundles the package puts `worker` and the grammars somewhere and names them in `resources`.
- **What it changes in your process.** While a grammar loads, for some milliseconds, V8's flags for optimising WebAssembly are off. Left on, V8 takes up to 2.4 GB to optimise one grammar on Node 24. A WebAssembly module of yours compiled in that moment works and stays unoptimised.

It needs Node 24 or later, or Bun.

## Working on it

Node and Bun run `src/` as it is. `pnpm build` makes `dist/` for whoever loads the package from `node_modules`.

```sh
pnpm --filter @cognia/code-index test
pnpm --filter @cognia/code-index pack:test            # install the tarball elsewhere and use it
node packages/code-index/bench/accuracy.mjs           # against the TypeScript compiler
node packages/code-index/bench/cost.mjs <directory>   # time and memory, on Node and Bun
```
