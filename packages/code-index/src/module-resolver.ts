// Which file a module specifier means.
//
// JavaScript and TypeScript follow the project's own rules: `get-tsconfig` reads
// the configuration (`paths`, `extends`, which files a project has), and
// `enhanced-resolve` finds the file (package `exports`, workspace packages,
// `./foo.js` written for `foo.ts`). Both are plain JavaScript, so nothing has to
// be shipped per platform. Python and Rust have no such configuration to read; a
// specifier is matched against the indexed paths, and only a single match counts.

import fs from "node:fs"
import { isBuiltin } from "node:module"
import path from "node:path"

import enhancedResolve, { type Resolver } from "enhanced-resolve"
import {
  createFilesMatcher,
  createPathsMatcher,
  parseTsconfig,
  type FileMatcher,
  type TsConfigJsonResolved,
} from "get-tsconfig"

import { languageFor } from "./languages/index.ts"
import type { ModuleTarget } from "./specifiers.ts"

export interface ModuleResolver {
  resolve(fromFile: string, specifier: string): ModuleTarget
  /** Forget what the file system looked like: files or configuration changed. */
  refresh(): void
}

const { CachedInputFileSystem, ResolverFactory } = enhancedResolve

const OUTSIDE: ModuleTarget = { state: "outside" }
const MISSING: ModuleTarget = { state: "missing" }

/** What the file system said is kept until `refresh`, and at most this long. */
const REMEMBER_MS = 10 * 60_000

const EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".d.ts", ".js", ".jsx", ".mjs", ".cjs", ".json"]
// TypeScript sources import the names their output will have.
const EXTENSION_ALIAS = {
  ".js": [".ts", ".tsx", ".d.ts", ".js", ".jsx"],
  ".jsx": [".tsx", ".jsx"],
  ".mjs": [".mts", ".d.mts", ".mjs"],
  ".cjs": [".cts", ".d.cts", ".cjs"],
}
const CONDITIONS = ["types", "import", "require", "node", "default"]

/** A specifier npm would accept as a package, rather than an alias like `@/x`, `~/x` or `#x`. */
const PACKAGE_SPECIFIER = /^(?!~\/)(@[a-z0-9~-][\w.~-]*\/)?[a-z0-9~-][\w.~-]*(\/|$)/i

const isRelative = (specifier: string): boolean => /^\.{1,2}(\/|$)/.test(specifier)

export interface ModuleResolverOptions {
  /** The canonical root (no symlinks on the way). */
  root: string
  /** The files the index covers, for languages matched by path. */
  files: () => Iterable<string>
}

/** One tsconfig, as far as imports are concerned. */
interface Project {
  includes: FileMatcher
  /** The places its `paths` and `baseUrl` name for a specifier. */
  places: (specifier: string) => string[]
  /** Finds packages under the project's own conditions. */
  resolver: Resolver
}

export function createModuleResolver({ root, files }: ModuleResolverOptions): ModuleResolver {
  const fileSystem = new CachedInputFileSystem(fs, REMEMBER_MS)
  /** By the conditions package `exports` are read under. */
  const resolvers = new Map<string, Resolver>()
  /** The projects configured at or above a directory, closest first. */
  const projects = new Map<string, readonly Project[]>()
  let answers = new Map<string, ModuleTarget>()
  let tails: Map<string, string[]> | null = null

  function resolverFor(customConditions: readonly string[] = []): Resolver {
    const key = customConditions.join()
    let resolver = resolvers.get(key)
    if (!resolver) {
      resolver = ResolverFactory.createResolver({
        fileSystem,
        useSyncFileSystemCalls: true,
        extensions: EXTENSIONS,
        extensionAlias: EXTENSION_ALIAS,
        conditionNames: [...customConditions, ...CONDITIONS],
        mainFields: ["types", "module", "main"],
      })
      resolvers.set(key, resolver)
    }
    return resolver
  }

  /** The project at `file` and those it refers to; none when it cannot be read. */
  function projectsAt(file: string, seen: Set<string> = new Set()): Project[] {
    if (seen.has(file)) return []
    seen.add(file)
    let config: TsConfigJsonResolved
    try {
      config = parseTsconfig(file)
    } catch {
      return []
    }
    const tsconfig = { path: file, config }
    const own: Project = {
      includes: createFilesMatcher(tsconfig),
      places: createPathsMatcher(tsconfig) ?? (() => []),
      resolver: resolverFor(config.compilerOptions?.customConditions),
    }
    const referred = (config.references ?? []).flatMap((reference) => {
      const target = path.resolve(path.dirname(file), reference.path)
      return projectsAt(
        target.endsWith(".json") ? target : path.join(target, "tsconfig.json"),
        seen
      )
    })
    return [own, ...referred]
  }

  function projectsAbove(dir: string): readonly Project[] {
    let known = projects.get(dir)
    if (!known) {
      const config = ["tsconfig.json", "jsconfig.json"]
        .map((name) => path.join(dir, name))
        .find((file) => fs.existsSync(file))
      const farther = dir !== root && dir.startsWith(root) ? projectsAbove(path.dirname(dir)) : []
      known = config ? [...projectsAt(config), ...farther] : farther
      projects.set(dir, known)
    }
    return known
  }

  /**
   * The closest project that has the file among its own decides alone. Tests and
   * scripts are often in none; for them each enclosing one may say what an alias
   * means, the closest first.
   */
  function projectsOf(absolute: string): readonly Project[] {
    const above = projectsAbove(path.dirname(absolute))
    const own = above.find((project) => project.includes(absolute))
    return own ? [own] : above
  }

  function find(resolver: Resolver, dir: string, request: string): string | null {
    try {
      return resolver.resolveSync({}, dir, request) || null
    } catch {
      return null
    }
  }

  function targetAt(absolute: string): ModuleTarget {
    const rel = path.relative(root, absolute).split(path.sep).join("/")
    if (!rel || rel.startsWith("../") || path.isAbsolute(rel) || /(^|\/)node_modules\//.test(rel))
      return OUTSIDE
    const language = languageFor(rel)
    return language && language !== "markdown" ? { state: "file", path: rel } : OUTSIDE
  }

  function resolveScript(
    dir: string,
    specifier: string,
    projects: readonly Project[]
  ): ModuleTarget {
    if (isBuiltin(specifier)) return OUTSIDE
    const isLocal = isRelative(specifier) || path.isAbsolute(specifier)
    if (!isLocal)
      for (const { places, resolver } of projects)
        for (const place of places(specifier)) {
          const found = find(resolver, dir, place)
          if (found) return targetAt(found)
        }
    const found = find(projects[0]?.resolver ?? resolverFor(), dir, specifier)
    if (found) return targetAt(found)
    return !isLocal && PACKAGE_SPECIFIER.test(specifier) ? OUTSIDE : MISSING
  }

  /** Paths without extension, by every trailing part of them. */
  function pathTails(): Map<string, string[]> {
    if (tails) return tails
    tails = new Map()
    for (const file of files()) {
      const language = languageFor(file)
      if (language !== "python" && language !== "rust") continue
      const bare = file.replace(/\.[^.]+$/, "").replace(/\/(__init__|mod)$/, "")
      for (let at = 0; at !== -1; at = bare.indexOf("/", at + 1)) {
        const tail = `${language}:${at === 0 ? bare : bare.slice(at + 1)}`
        const list = tails.get(tail)
        if (list) list.push(file)
        else tails.set(tail, [file])
      }
    }
    return tails
  }

  const only = (list: readonly string[] | undefined): string | null =>
    list?.length === 1 ? list[0]! : null

  function resolvePython(from: string, specifier: string): ModuleTarget {
    const dots = /^\.*/.exec(specifier)![0].length
    const rest = specifier.slice(dots).split(".").filter(Boolean).join("/")
    if (dots === 0) {
      const matches = pathTails().get(`python:${rest}`)
      if (!matches) return OUTSIDE
      const match = only(matches)
      return match ? { state: "file", path: match } : MISSING
    }
    let dir = path.posix.dirname(from)
    for (let up = 1; up < dots; up += 1) dir = path.posix.dirname(dir)
    const base = path.posix.normalize(path.posix.join(dir, rest))
    const match = (pathTails().get(`python:${base}`) ?? []).find((file) =>
      [`${base}.py`, `${base}.pyi`, `${base}/__init__.py`].includes(file)
    )
    return match ? { state: "file", path: match } : MISSING
  }

  function resolveRust(from: string, specifier: string): ModuleTarget {
    const parts = specifier.split("::")
    const isLocal = /^(crate|self|super)$/.test(parts[0]!)
    if (!isLocal) return OUTSIDE
    const rest = parts.filter((part) => !/^(crate|self|super)$/.test(part)).join("/")
    if (!rest) return MISSING
    const source = /^(.*\/)?src\//.exec(from)?.[0] ?? ""
    const inCrate = (pathTails().get(`rust:${rest}`) ?? []).filter((file) =>
      file.startsWith(source)
    )
    const match = only(inCrate)
    return match ? { state: "file", path: match } : MISSING
  }

  /** Answers for one project set are the same for every file of a directory. */
  const setIds = new Map<Project, number>()
  const idOf = (project: Project): number => {
    let id = setIds.get(project)
    if (id === undefined) setIds.set(project, (id = setIds.size))
    return id
  }

  return {
    resolve(from, written) {
      const language = languageFor(from)
      const absolute = path.join(root, from)
      const isScript = language !== "python" && language !== "rust"
      // `./worker.ts?worker` is the file, asked for in some way.
      const specifier = isScript ? written.replace(/\?.*$/, "") : written
      const projects = isScript && !isRelative(specifier) ? projectsOf(absolute) : []
      const key = [language, projects.map(idOf).join(), path.dirname(absolute), specifier].join(
        "\0"
      )
      let answer = answers.get(key)
      if (!answer) {
        answer =
          language === "python"
            ? resolvePython(from, specifier)
            : language === "rust"
              ? resolveRust(from, specifier)
              : resolveScript(path.dirname(absolute), specifier, projects)
        answers.set(key, answer)
      }
      return answer
    },
    refresh() {
      answers = new Map()
      tails = null
      projects.clear()
      setIds.clear()
      fileSystem.purge()
    },
  }
}
