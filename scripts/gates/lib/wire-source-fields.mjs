/**
 * Holds a response contract to the Rust type it says it describes.
 *
 * A `$def` in `protocol/companion-response-schemas.json` names its Rust type in
 * `x-cognia-wire-source`, and the Host refuses an answer its strict schema does
 * not allow. A field added to the struct alone therefore turns a working
 * command into a 500 for every remote caller, while the desktop, which does not
 * go through the contract, keeps working.
 */

/**
 * Types of the crates pinned from cognia-services, whose sources are not in this
 * tree. Each one needs a Rust test that puts a real value through the contract:
 * `RoomDescriptor` has it in `crates/cognia-companion/src/signaling/pairing.rs`.
 */
const EXTERNAL_WIRE_TYPES = new Set(["cognia_signaling_core::RoomDescriptor"])

/**
 * The Rust source a contract names, or null for a TypeScript or prose one.
 * `named` is false when only a file is given: its JSON may be built by hand.
 */
export function rustWireSource(definition, definitionName) {
  const text = String(definition["x-cognia-wire-source"] ?? "")
  const file = text.match(/((?:crates|src-tauri)\/[\w/.-]+\.rs)\b\s*([A-Z]\w*)?/)
  if (file) return { type: file[2] ?? definitionName, hint: file[1], named: Boolean(file[2]) }
  const path = text.match(/^((?:[\w-]+::)+)([A-Z]\w*)(?=$|[\s(;,.])/)
  if (path) return { type: path[2], hint: path[1].split("::").filter(Boolean)[0], named: true }
  return null
}

const words = (name) =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .split("_")
    .filter(Boolean)

/** serde's `rename_all`, for a snake_case field or a PascalCase variant. */
export function renameWire(name, style) {
  const parts = words(name).map((word) => word.toLowerCase())
  const pascal = parts.map((word) => word[0].toUpperCase() + word.slice(1)).join("")
  switch (style) {
    case "camelCase":
      return pascal[0].toLowerCase() + pascal.slice(1)
    case "PascalCase":
      return pascal
    case "snake_case":
      return parts.join("_")
    case "SCREAMING_SNAKE_CASE":
      return parts.join("_").toUpperCase()
    case "kebab-case":
      return parts.join("-")
    case "lowercase":
      return parts.join("")
    case "UPPERCASE":
      return parts.join("").toUpperCase()
    default:
      return name
  }
}

/** The serde arguments that apply to serializing, from one item's attributes. */
function serdeArguments(attributes) {
  const text = [...attributes.matchAll(/#\[serde\(([\s\S]*?)\)\]/g)]
    .map((match) => match[1])
    .join(",")
  const renameIn = (key) =>
    text.match(new RegExp(`\\b${key}\\s*=\\s*"([^"]+)"`))?.[1] ??
    text.match(new RegExp(`\\b${key}\\s*\\([^)]*serialize\\s*=\\s*"([^"]+)"`))?.[1]
  return {
    renameAll: renameIn("rename_all"),
    rename: renameIn("rename"),
    flatten: /\bflatten\b/.test(text),
    skipped: /\bskip\b(?!_)|\bskip_serializing\b(?!_if)/.test(text),
    omittable: /\bskip_serializing_if\b/.test(text),
    custom: /\b(?:into|transparent|tag|untagged)\b/.test(text),
  }
}

/** Splits a body on top-level commas; brackets of every kind nest. */
function splitItems(body) {
  const items = []
  let depth = 0
  let current = ""
  let previous = ""
  for (const ch of body) {
    if ("<([{".includes(ch)) depth += 1
    // `->` closes nothing.
    else if (")]}".includes(ch) || (ch === ">" && previous !== "-")) depth -= 1
    if (ch === "," && depth === 0) {
      items.push(current)
      current = ""
    } else current += ch
    previous = ch
  }
  if (current.trim()) items.push(current)
  return items
}

function bracedBody(source, open) {
  let depth = 0
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1
    else if (source[index] === "}" && (depth -= 1) === 0) return source.slice(open + 1, index)
  }
  return null
}

/**
 * Every named-field struct and unit-only enum of a comment-stripped Rust
 * source. `opaque` marks a type whose wire form the attributes do not spell out.
 */
export function parseRustWireTypes(source, file) {
  const types = []
  const item =
    /((?:#\[(?:[^[\]]|\[[^\]]*\])*\]\s*)*)(?:pub(?:\([^)]*\))?\s+)?(struct|enum)\s+(\w+)\s*(?:<[^>{]*>)?\s*(?:where[^{]*)?\{/g
  for (const match of source.matchAll(item)) {
    const [, attributes, kind, name] = match
    const body = bracedBody(source, match.index + match[0].length - 1)
    if (body === null) continue
    const outer = serdeArguments(attributes)
    const type = { name, file, kind, opaque: outer.custom, fields: [], variants: [] }
    for (const raw of splitItems(body)) {
      const parsed = raw.match(/^\s*((?:#\[(?:[^[\]]|\[[^\]]*\])*\]\s*)*)([\s\S]*)$/)
      const own = serdeArguments(parsed[1])
      if (own.skipped) continue
      if (kind === "enum") {
        const variant = parsed[2].trim().match(/^(\w+)\s*(?:=\s*[-\w]+)?$/)
        if (variant) type.variants.push(own.rename ?? renameWire(variant[1], outer.renameAll))
        else if (parsed[2].trim()) type.opaque = true
        continue
      }
      const field = parsed[2].trim().match(/^(?:pub(?:\([^)]*\))?\s+)?(?:r#)?(\w+)\s*:/)
      if (!field) continue
      if (own.flatten) type.opaque = true
      else
        type.fields.push({
          wire: own.rename ?? renameWire(field[1], outer.renameAll),
          omittable: own.omittable,
        })
    }
    types.push(type)
  }
  return types
}

/** The types a wire source can mean: the named one, narrowed by its path. */
export function candidatesFor({ type, hint }, typesByName) {
  const named = typesByName.get(type) ?? []
  const crate = `crates/${hint.replace(/_/g, "-")}/`
  const near = named.filter((entry) => entry.file === hint || entry.file.startsWith(crate))
  return near.length ? near : named
}

function driftOf(definition, type) {
  if (type.kind === "enum") {
    const allowed = new Set(definition.enum ?? [])
    return allowed.size
      ? type.variants
          .filter((variant) => !allowed.has(variant))
          .map((variant) => `does not allow the value "${variant}"`)
      : []
  }
  const problems = []
  const properties = definition.properties ?? {}
  const narrowed = new Set(definition["x-cognia-wire-omits"] ?? [])
  const required = new Set(definition.required ?? [])
  for (const { wire, omittable } of type.fields) {
    if (narrowed.has(wire)) continue
    if (!(wire in properties)) {
      if (definition.additionalProperties === false) problems.push(`does not allow \`${wire}\``)
    } else if (omittable && required.has(wire))
      problems.push(`requires \`${wire}\`, which the type leaves out when it is empty`)
  }
  return problems
}

/**
 * Where a contract and its Rust type disagree in a way that refuses a real
 * answer. `x-cognia-wire-omits` lists the fields the arm removes on purpose.
 */
export function wireSourceDrift(definitions, typesByName) {
  const drift = []
  for (const [name, definition] of Object.entries(definitions)) {
    const wireSource = rustWireSource(definition, name)
    if (!wireSource || !(definition.properties || definition.enum)) continue
    const candidates = candidatesFor(wireSource, typesByName)
    if (!candidates.length) {
      if (wireSource.named && !EXTERNAL_WIRE_TYPES.has(`${wireSource.hint}::${wireSource.type}`))
        drift.push({
          name,
          kind: "wire-source-unresolved",
          detail: `names \`${wireSource.type}\`, which no Rust source here defines`,
        })
      continue
    }
    const results = candidates
      .filter((type) => !type.opaque)
      .map((type) => ({ type, problems: driftOf(definition, type) }))
    if (!results.length) continue
    // Two crates may share a type name; the contract describes one of them.
    if (results.some((result) => result.problems.length === 0)) continue
    const best = results.sort((a, b) => a.problems.length - b.problems.length)[0]
    drift.push({
      name,
      kind: "response-schema-drift",
      detail: `${best.type.file} ${best.type.name}: the contract ${best.problems.join("; ")}`,
    })
  }
  return drift
}
