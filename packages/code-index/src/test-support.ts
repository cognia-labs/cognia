// Real code indexes over small repositories, for the tests.

import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"

import { realPath } from "./canonical-path.ts"
import { extractFile } from "./extractor.ts"
import { createGraph, type Graph, type Traversal } from "./graph.ts"
import { createIndexWriter, type IndexWriter } from "./index-writer.ts"
import type { ExtractedFile, ExtractedRelation } from "./model.ts"
import { createStore, type GraphNode, type IndexStore } from "./store.ts"

export type Files = Readonly<Record<string, string>>

/** Windows removes no open file, and only Node has `rm` try again. */
async function removeOnceClosed(directory: string): Promise<void> {
  for (let left = 50; ; left -= 1)
    try {
      return await fsp.rm(directory, { recursive: true, force: true })
    } catch (error) {
      if (left === 0) throw error
      await delay(50)
    }
}

/** A directory with `files` in it, by its real path; removed when the test ends. */
export async function tmpRepo(
  t: { after(fn: () => unknown): void },
  files: Files
): Promise<string> {
  const root = realPath(await fsp.mkdtemp(path.join(os.tmpdir(), "code-index-")))
  // What is opened in it is closed by later hooks, so this one does not wait.
  t.after(() => void removeOnceClosed(root))
  await writeFiles(root, files)
  return root
}

export async function writeFiles(root: string, files: Files): Promise<void> {
  for (const [rel, text] of Object.entries(files)) {
    await fsp.mkdir(path.dirname(path.join(root, rel)), { recursive: true })
    await fsp.writeFile(path.join(root, rel), text)
  }
}

export interface TestIndex {
  root: string
  store: IndexStore
  graph: Graph
  writer: IndexWriter
  /** Write files, or remove those given as null, and bring the index up to date. */
  change(files: Readonly<Record<string, string | null>>): Promise<void>
  node(id: string): GraphNode
  /** What a symbol uses, uses it, or can break with it: `kind id`, sorted. */
  from(direction: "callers" | "callees" | "impact", id: string, depth?: number): string[]
  /** The names of the relations of `id` that stay uncertain, with why. */
  uncertain(direction: "callers" | "callees" | "impact", id: string): string[]
}

/** An index in memory over `files`. */
export async function indexed(
  t: { after(fn: () => unknown): void },
  files: Files
): Promise<TestIndex> {
  const root = await tmpRepo(t, files)
  const store = createStore({ database: ":memory:" })
  const writer = createIndexWriter({ root, database: ":memory:", store })
  t.after(() => {
    writer.dispose()
    store.close()
  })
  await writer.sync("all")
  const graph = createGraph(store)
  const node = (id: string): GraphNode => {
    const found = store.nodeById(id)
    if (!found) throw new Error(`no node ${id}; there are: ${allIds(store).join(", ")}`)
    return found
  }
  const ask = (
    direction: "callers" | "callees" | "impact",
    id: string,
    depth?: number
  ): Traversal => graph[direction](node(id).key, { ...(depth ? { depth } : {}), samples: 100 })
  return {
    root,
    store,
    graph,
    writer,
    node,
    async change(files) {
      for (const [rel, text] of Object.entries(files)) {
        if (text === null) await fsp.rm(path.join(root, rel), { recursive: true, force: true })
        else await writeFiles(root, { [rel]: text })
      }
      await writer.sync(Object.keys(files))
    },
    from: (direction, id, depth = 1) =>
      ask(direction, id, depth)
        .reached.map((it) => `${it.by.kind} ${it.node.id}`)
        .sort(),
    uncertain: (direction, id) =>
      ask(direction, id)
        .uncertain.samples.map((it) => `${it.why} ${it.name}`)
        .sort(),
  }
}

/** Every node id in the index, in order. */
export function allIds(store: IndexStore): string[] {
  return store
    .allFiles()
    .flatMap((file) => {
      const ids: string[] = []
      for (let key = file.first_node ?? 1; key <= (file.last_node ?? 0); key += 1)
        ids.push(store.node(key)!.id)
      return ids
    })
    .sort()
}

/**
 * Everything a question can learn from the index, without the keys, times and
 * order of writing, so that two ways of building it can be compared.
 */
export function contents(store: IndexStore): unknown {
  const graph = createGraph(store)
  const idOf = (key: number | null) => (key === null ? null : store.node(key)!.id)
  return store
    .allFiles()
    .sort((a, b) => (a.path < b.path ? -1 : 1))
    .map((file) => ({
      path: file.path,
      hash: file.content_hash,
      errors: file.errors,
      skipped: file.skipped,
      modules: store.modulesOf(file.id).map((module) => ({
        specifier: module.specifier,
        state: module.state,
        target: module.target === null ? null : store.file(module.target)!.path,
      })),
      nodes: Array.from(
        { length: file.first_node === null ? 0 : file.last_node! - file.first_node + 1 },
        (_, at) => {
          const { key, file: _file, parent, ...node } = store.node(file.first_node! + at)!
          return {
            ...node,
            parent: idOf(parent),
            relations: store.relationsFrom(key).map((relation) => ({
              kind: relation.kind,
              line: relation.line,
              col: relation.col,
              name: relation.member ?? relation.path ?? relation.value,
              to: graph.target(relation)?.id ?? null,
            })),
          }
        }
      ),
    }))
}

/**
 * What one file contributes, in words: `<source> <kind> <what>`, where what is a
 * symbol of the file, `path of "module"`, or `?` with the name nobody could settle.
 */
export async function described(
  filePath: string,
  source: string
): Promise<{ file: ExtractedFile; symbols: string[]; relations: string[]; links: string[] }> {
  const file = await extractFile(filePath, source)
  const name = (at: number) => (at === 0 ? "file" : file.nodes[at]!.qualified_name)
  const goal = (it: Omit<Partial<ExtractedRelation>, "source" | "kind">): string => {
    const member = it.member === undefined ? "" : `.${it.member}`
    if (it.target !== undefined) return name(it.target)
    if (it.value !== undefined) return `?value ${it.value}`
    if (it.module === undefined) return `?${member}`
    return `${it.path}${member} of "${file.modules[it.module]}"`
  }
  return {
    file,
    symbols: file.nodes.slice(1).map((node) => `${node.kind} ${node.qualified_name}`),
    relations: file.relations.map((it) => `${name(it.source)} ${it.kind} ${goal(it)}`),
    links: file.links.map((it) =>
      [name(it.owner), it.role, it.name, it.instance ? "a" : "", goal(it)].filter(Boolean).join(" ")
    ),
  }
}
