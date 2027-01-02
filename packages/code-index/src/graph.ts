// Who relates to whom, across files.
//
// A relation inside one file is stored with its target. One that leaves its file
// is stored as where to look: a module and a path in it. This module follows
// such a path (`follow`), through re-exports, namespaces, inherited members and
// declared types, and does the same backwards to find who leads to a symbol.
// Because nothing found this way is written down, an edit can leave nothing
// stale behind.
//
// A relation either leads to one symbol or it is uncertain. Uncertain ones are
// reported beside the result, never in it: a call on a receiver of unknown type
// is no evidence for any method with that name.

import type { RelationKind } from "./model.ts"
import type { GraphNode, IndexReader, StoredLink, StoredRelation } from "./store.ts"

/** Where one symbol relates to another. */
export interface Site {
  kind: RelationKind
  line: number
  col: number
}

/** A symbol a traversal reached, at its hop distance from the start. */
export interface Reached {
  node: GraphNode
  distance: number
  /** The relation that led to it, and the symbol on its other end. */
  by: Site
  through: GraphNode
}

/** Something that may be a relation of the start, and why nobody can tell. */
export interface Uncertain {
  /** The symbol whose code it is in. */
  node: GraphNode
  site: Site
  /** The name as it stands in the code. */
  name: string
  /**
   * `receiver`: the type of what it is called on is not known.
   * `value`: it calls a value it was given.
   * `import`: the import, or the name in it, was not found.
   */
  why: "receiver" | "value" | "import"
  /** Symbols with that name, when looking from the calling side. */
  candidates: GraphNode[]
}

export interface Traversal {
  reached: Reached[]
  /** True when `reached` stops at the limit and there is more. */
  incomplete: boolean
  /** Uncertain relations of the start itself; `total` counts up to a limit. */
  uncertain: { total: number; atLeast: boolean; samples: Uncertain[] }
}

export interface TraversalOptions {
  depth?: number
  /** The most symbols to reach. */
  limit?: number
  /** The most uncertain relations to describe. */
  samples?: number
}

const DEFAULT_DEPTH = 3
/**
 * The most nodes one traversal returns. Exported because a result that reaches
 * this cap is a floor, not a total.
 */
export const GRAPH_TRAVERSAL_MAX = 500
const DEFAULT_SAMPLES = 5
/** Relations by name looked at to count the uncertain ones. */
const UNCERTAIN_SCAN = 5_000

/** What code runs or uses, as opposed to what it mentions in types. */
const USE_KINDS: ReadonlySet<RelationKind> = new Set(["calls", "renders", "references"])
/** Everything a change to a symbol can break. */
const IMPACT_KINDS: ReadonlySet<RelationKind> = new Set([
  "calls",
  "renders",
  "references",
  "types",
  "extends",
  "implements",
  "imports",
  "exports",
])
/** Kinds whose failure to resolve is worth reporting; a property read is not. */
const REPORTED_KINDS: ReadonlySet<RelationKind> = new Set([
  "calls",
  "renders",
  "extends",
  "implements",
  "types",
])

const TYPE_KINDS: ReadonlySet<string> = new Set([
  "interface",
  "type_alias",
  "class",
  "enum",
  "struct",
  "trait",
])
const TYPE_RELATIONS: ReadonlySet<RelationKind> = new Set(["types", "extends", "implements"])
const CALL_RELATIONS: ReadonlySet<RelationKind> = new Set(["calls", "renders"])
/** Kinds that are never what a call by name means. */
const NEVER_CALLED: ReadonlySet<string> = new Set([
  "file",
  "section",
  "interface",
  "type_alias",
  "namespace",
])

const SCRIPT_LANGUAGES: ReadonlySet<string> = new Set(["typescript", "javascript"])

/** Whether code in one language can name symbols of the other. */
const sameWorld = (a: string, b: string): boolean =>
  a === b || (SCRIPT_LANGUAGES.has(a) && SCRIPT_LANGUAGES.has(b))

/** Re-exports, aliases and base types are followed this far. */
const MAX_FOLLOW = 24

/** Where a path has led so far. */
type Place =
  /** A whole module, by the id of its file. */
  | { file: number }
  /** A symbol; `instance` when it is a value of that type; `built` when it is the object that function builds. */
  | { node: GraphNode; instance: boolean; built: boolean }

export interface Graph {
  /** The symbol a stored relation leads to, or null when that is not certain. */
  target(relation: StoredRelation): GraphNode | null
  /** What uses a symbol, directly or through others. */
  callers(key: number, options?: TraversalOptions): Traversal
  /** What a symbol uses. */
  callees(key: number, options?: TraversalOptions): Traversal
  /** What a change to a symbol can reach. */
  impact(key: number, options?: TraversalOptions): Traversal
}

/** `a.b().c` → `a`, then `.b`, `()`, `.c`. */
function splitPath(path: string): { name: string; steps: string[] } {
  const steps = path.match(/\.[^.()[\]]+|\(\)|\[\]/g) ?? []
  const length = steps.reduce((sum, step) => sum + step.length, 0)
  return { name: path.slice(0, path.length - length), steps }
}

export function createGraph(store: IndexReader): Graph {
  // Answers hold for one revision of the index.
  let revision = -1
  let followed = new Map<string, GraphNode | null>()
  let nodes = new Map<number, GraphNode | null>()

  function read<T>(fn: () => T): T {
    return store.read(() => {
      const current = store.revision()
      if (current !== revision) {
        revision = current
        followed = new Map()
        nodes = new Map()
      }
      return fn()
    })
  }

  function node(key: number): GraphNode | null {
    let found = nodes.get(key)
    if (found === undefined) nodes.set(key, (found = store.node(key)))
    return found
  }

  // ---- forwards: where a path leads ----

  function choose(places: Place[], forType: boolean): Place | null {
    // One name may be a type and a value; the relation says which is meant.
    const fits = (place: Place) => !("node" in place) || TYPE_KINDS.has(place.node.kind) === forType
    return places.find(fits) ?? places[0] ?? null
  }

  function placeOf(link: StoredLink, forType: boolean, steps: number): Place | null {
    if (link.target !== null) {
      const target = node(link.target)
      if (!target) return null
      const built = link.target === link.owner && link.role === "returns"
      return { node: target, instance: link.instance === 1, built }
    }
    if (link.module === null || link.path === null) return null
    const place = followModule(link.module, link.path, forType, steps + 1)
    return place && "node" in place && link.instance === 1 ? { ...place, instance: true } : place
  }

  function followModule(
    module: number,
    path: string,
    forType: boolean,
    steps: number
  ): Place | null {
    if (steps > MAX_FOLLOW) return null
    const target = store.module(module)?.target
    return target == null ? null : followFile(target, path, forType, steps + 1)
  }

  function followFile(file: number, path: string, forType: boolean, steps: number): Place | null {
    const { name, steps: rest } = splitPath(path)
    let place: Place | null =
      name === "*" ? { file } : exported(file, name, forType, steps, new Set())
    for (const step of rest) {
      if (!place) return null
      place =
        step === "()"
          ? returned(place, steps + 1)
          : step === "[]"
            ? null
            : member(place, step.slice(1), forType, steps + 1)
    }
    return place
  }

  function exported(
    file: number,
    name: string,
    forType: boolean,
    steps: number,
    seen: Set<number>
  ): Place | null {
    if (steps > MAX_FOLLOW || seen.has(file)) return null
    seen.add(file)
    const owner = store.file(file)?.first_node
    if (owner == null) return null
    const places: Place[] = []
    for (const link of store.links(owner, "export", name)) {
      const place = placeOf(link, forType, steps + 1)
      if (place) places.push(place)
    }
    if (places.length > 0) return choose(places, forType)
    // `export *` passes on every name but the default one.
    if (name === "default") return null
    for (const star of store.links(owner, "star")) {
      const from = star.module === null ? null : store.module(star.module)?.target
      const place = from == null ? null : exported(from, name, forType, steps + 1, seen)
      if (place) return place
    }
    return null
  }

  /** What calling something gives. */
  function returned(place: Place, steps: number): Place | null {
    if (!("node" in place) || steps > MAX_FOLLOW) return null
    for (const link of store.links(place.node.key, "returns")) {
      const result = placeOf(link, true, steps + 1)
      if (result) return result
    }
    // `const f = g`: calling one is calling the other.
    for (const link of store.links(place.node.key, "is")) {
      const other = link.instance === 1 ? null : placeOf(link, false, steps + 1)
      if (other) return returned(other, steps + 1)
    }
    return null
  }

  function member(place: Place, name: string, forType: boolean, steps: number): Place | null {
    if (steps > MAX_FOLLOW) return null
    if ("file" in place) return exported(place.file, name, forType, steps, new Set())
    const owner = place.node
    // A member of an enum is the enum's own business.
    if (owner.kind === "enum") return place
    // What is declared inside a function is reached through what it returns, not through its name.
    const isFunction = owner.kind === "function" || owner.kind === "method"
    if (isFunction && !place.built) return null
    const through = (role: "is" | "base"): Place | null => {
      for (const link of store.links(owner.key, role)) {
        const other = placeOf(link, true, steps + 1)
        const found = other ? member(other, name, forType, steps + 1) : null
        if (found) return found
      }
      return null
    }
    // The declared type of a constant says what its members are, not its value.
    const declared = through("is")
    if (declared) return declared
    for (const link of store.links(owner.key, "member", name)) {
      const found = placeOf(link, forType, steps + 1)
      if (found) return found
    }
    const [own] = store.children(owner.key, name)
    return own ? { node: own, instance: false, built: false } : through("base")
  }

  function target(relation: StoredRelation): GraphNode | null {
    if (relation.target !== null) return node(relation.target)
    if (relation.module === null || relation.path === null) return null
    const file = store.module(relation.module)?.target
    if (file == null) return null
    const forType = TYPE_RELATIONS.has(relation.kind)
    const isCall = CALL_RELATIONS.has(relation.kind)
    const path = relation.member === null ? relation.path : `${relation.path}.${relation.member}`
    // Calling what a module is means calling its default export (CommonJS).
    const lookFor = isCall && path === "*" ? "default" : path
    const key = `${file}\0${forType ? "t" : "v"}\0${isCall ? "c" : ""}\0${lookFor}`
    let found = followed.get(key)
    if (found === undefined) {
      const place = followFile(file, lookFor, forType, 0)
      // A value of a type is not that type, except where the file itself is all there is.
      const isSymbol = place && "node" in place && (!place.instance || place.node.kind === "file")
      found = isSymbol ? place.node : null
      followed.set(key, found)
    }
    return found
  }

  // ---- backwards: what leads to a symbol ----

  /** Every module file and name a symbol can be imported by. */
  function exportNames(symbol: GraphNode): { file: number; name: string }[] {
    const out: { file: number; name: string }[] = []
    const seen = new Set<string>()
    const add = (file: number, name: string) => {
      const key = `${file}\0${name}`
      if (seen.has(key)) return
      seen.add(key)
      out.push({ file, name })
    }
    const home = store.file(symbol.file)?.first_node
    if (home == null) return out
    for (const link of store.links(home, "export"))
      if (link.target === symbol.key) add(symbol.file, link.name)
    for (let at = 0; at < out.length; at += 1) {
      const { file, name } = out[at]!
      for (const request of store.modulesMeaning(file))
        for (const link of store.linksThrough(request.id)) {
          if (link.role === "export" && link.path === name) add(request.file, link.name)
          else if (link.role === "star" && name !== "default") add(request.file, name)
        }
    }
    return out
  }

  /** Whether some file passes the whole module `file` on as a named export. */
  function isGrouped(file: number): boolean {
    return store
      .modulesMeaning(file)
      .some((request) => store.linksThrough(request.id).some((link) => link.path === "*"))
  }

  function incoming(symbol: GraphNode): StoredRelation[] {
    const out = [...store.relationsTo(symbol.key)]
    if (symbol.kind === "file") return out
    const parent = symbol.parent === null ? null : node(symbol.parent)
    const names = parent?.kind === "file" ? exportNames(symbol) : []
    for (const { file, name } of names)
      for (const request of store.modulesMeaning(file))
        for (const relation of [
          ...store.relationsAt(name, request.id),
          ...(name === "default" ? store.relationsAt("*", request.id) : []),
        ])
          // The name may lead elsewhere: to the type of that name, or to another file first.
          if (relation.member === null && target(relation)?.key === symbol.key) out.push(relation)
    // A member is always reached by its own name.
    if (parent?.kind !== "file" || names.some(({ file }) => isGrouped(file)))
      for (const relation of store.relationsNamed(symbol.name, Number.MAX_SAFE_INTEGER))
        if (relation.module !== null && target(relation)?.key === symbol.key) out.push(relation)
    return out
  }

  /** Files that import the whole of `file`, for a traversal that starts at a file. */
  function importers(file: number): { node: GraphNode; site: Site }[] {
    const out: { node: GraphNode; site: Site }[] = []
    for (const request of store.modulesMeaning(file)) {
      const key = store.file(request.file)?.first_node
      const importer = key == null ? null : node(key)
      if (importer) out.push({ node: importer, site: { kind: "imports", line: 1, col: 0 } })
    }
    return out
  }

  // ---- traversal ----

  interface Step {
    node: GraphNode
    site: Site
  }

  const siteOf = ({ kind, line, col }: StoredRelation): Site => ({ kind, line, col })

  function incomingSteps(
    symbol: GraphNode,
    kinds: ReadonlySet<RelationKind>,
    climb: boolean,
    fromFile: boolean
  ): Step[] {
    if (symbol.kind === "file") return fromFile ? importers(symbol.file) : []
    const steps: Step[] = []
    for (const relation of incoming(symbol)) {
      if (!kinds.has(relation.kind)) continue
      const source = node(relation.source)
      if (source) steps.push({ node: source, site: siteOf(relation) })
    }
    const parent = symbol.parent === null ? null : node(symbol.parent)
    // Running a class's constructor is what `new` does to the class. For impact,
    // code inside a function or an object is part of it as well.
    const isPart =
      parent !== null &&
      (symbol.name === "constructor" ||
        (climb && /^(function|method|constant|variable)$/.test(parent.kind)))
    if (isPart)
      steps.push({
        node: parent,
        site: { kind: "references", line: symbol.start_line, col: symbol.start_col },
      })
    return steps
  }

  /** The relations a symbol starts; a class starts those of its constructor too. */
  function outgoing(symbol: GraphNode): StoredRelation[] {
    const own = store.relationsFrom(symbol.key)
    if (symbol.kind !== "class") return own
    return [
      ...own,
      ...store.children(symbol.key, "constructor").flatMap((it) => store.relationsFrom(it.key)),
    ]
  }

  function traverse(
    start: GraphNode,
    { depth = DEFAULT_DEPTH, limit = GRAPH_TRAVERSAL_MAX }: TraversalOptions,
    stepsFrom: (symbol: GraphNode) => Step[]
  ): Pick<Traversal, "reached" | "incomplete"> {
    const visited = new Set([start.key])
    const reached: Reached[] = []
    let frontier = [start]
    for (let distance = 1; distance <= Math.max(0, depth) && frontier.length > 0; distance += 1) {
      const next: GraphNode[] = []
      for (const through of frontier)
        for (const step of stepsFrom(through)) {
          if (visited.has(step.node.key)) continue
          if (reached.length === limit) return { reached, incomplete: true }
          visited.add(step.node.key)
          reached.push({ node: step.node, distance, by: step.site, through })
          next.push(step.node)
        }
      frontier = next
    }
    return { reached, incomplete: false }
  }

  // ---- what stays uncertain ----

  const reasonFor = (relation: StoredRelation): Uncertain["why"] =>
    relation.value !== null ? "value" : relation.path !== null ? "import" : "receiver"

  const nameOf = (relation: StoredRelation): string =>
    relation.member ?? relation.value ?? relation.path ?? ""

  function collect(
    relations: Iterable<StoredRelation>,
    atLeast: boolean,
    samples: number,
    candidates: (relation: StoredRelation) => GraphNode[]
  ): Traversal["uncertain"] {
    const out: Traversal["uncertain"] = { total: 0, atLeast, samples: [] }
    for (const relation of relations) {
      out.total += 1
      if (out.samples.length >= samples) continue
      const from = node(relation.source)
      if (!from) continue
      out.samples.push({
        node: from,
        site: siteOf(relation),
        name: nameOf(relation),
        why: reasonFor(relation),
        candidates: candidates(relation),
      })
    }
    return out
  }

  const isUncertain = (relation: StoredRelation): boolean =>
    REPORTED_KINDS.has(relation.kind) && target(relation) === null

  /** Relations that name the symbol and lead nowhere: any of them may mean it. */
  function uncertainIncoming(symbol: GraphNode, samples: number): Traversal["uncertain"] {
    if (symbol.kind === "file" || symbol.kind === "section")
      return { total: 0, atLeast: false, samples: [] }
    const fits = (relation: StoredRelation): boolean => {
      const from = node(relation.source)
      return from !== null && sameWorld(from.language, symbol.language) && isUncertain(relation)
    }
    const found: StoredRelation[] = []
    let atLeast = false
    const isType = TYPE_KINDS.has(symbol.kind) && symbol.kind !== "class"
    const parent = symbol.parent === null ? null : node(symbol.parent)
    // `x.send()` can only mean a function that is a member of something, or
    // one that was put into something.
    const canBeMember =
      parent?.kind !== "file" ||
      !SCRIPT_LANGUAGES.has(symbol.language) ||
      incoming(symbol).some((relation) => relation.kind === "references")
    if (!isType && canBeMember) {
      const named = store.relationsNamed(symbol.name, UNCERTAIN_SCAN)
      atLeast = named.length === UNCERTAIN_SCAN
      found.push(...named.filter(fits))
    }
    for (const relation of store.relationsAt(symbol.name))
      if (relation.member === null && fits(relation)) found.push(relation)
    return collect(found, atLeast, samples, () => [])
  }

  function uncertainOutgoing(symbol: GraphNode, samples: number): Traversal["uncertain"] {
    return collect(outgoing(symbol).filter(isUncertain), false, samples, (relation) =>
      relation.value !== null
        ? []
        : store
            .nodesByName(nameOf(relation), 12)
            .filter((it) => !NEVER_CALLED.has(it.kind) && sameWorld(it.language, symbol.language))
            .slice(0, 3)
    )
  }

  // ---- the questions ----

  function from(
    key: number,
    options: TraversalOptions,
    stepsFrom: (symbol: GraphNode, start: GraphNode) => Step[],
    uncertain: (symbol: GraphNode, samples: number) => Traversal["uncertain"]
  ): Traversal {
    return read(() => {
      const start = node(key)
      if (!start)
        return {
          reached: [],
          incomplete: false,
          uncertain: { total: 0, atLeast: false, samples: [] },
        }
      return {
        ...traverse(start, options, (symbol) => stepsFrom(symbol, start)),
        uncertain: uncertain(start, options.samples ?? DEFAULT_SAMPLES),
      }
    })
  }

  return {
    target: (relation) => read(() => target(relation)),
    callers: (key, options = {}) =>
      from(
        key,
        options,
        (symbol, start) => incomingSteps(symbol, USE_KINDS, false, start.kind === "file"),
        uncertainIncoming
      ),
    callees: (key, options = {}) =>
      from(
        key,
        options,
        (symbol) =>
          outgoing(symbol).flatMap((relation) => {
            if (!USE_KINDS.has(relation.kind)) return []
            const to = target(relation)
            return to ? [{ node: to, site: siteOf(relation) }] : []
          }),
        uncertainOutgoing
      ),
    impact: (key, options = {}) =>
      from(
        key,
        options,
        (symbol, start) => incomingSteps(symbol, IMPACT_KINDS, true, start.kind === "file"),
        uncertainIncoming
      ),
  }
}
