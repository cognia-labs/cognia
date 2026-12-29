import { createHash } from "node:crypto"

/** Text for a reader. `example` is OpenAPI's spelling of `examples`. */
const SCHEMA_ANNOTATIONS = new Set(["title", "description", "example", "examples"])

/** Keywords whose value maps a name to a schema: the names are not keywords. */
const SCHEMA_MAPS = new Set([
  "$defs",
  "definitions",
  "dependentSchemas",
  "patternProperties",
  "properties",
])

/** Keywords whose value is a schema, or a list of schemas. */
const SUBSCHEMAS = new Set([
  "additionalProperties",
  "allOf",
  "anyOf",
  "contains",
  "else",
  "if",
  "items",
  "not",
  "oneOf",
  "prefixItems",
  "propertyNames",
  "then",
  "unevaluatedItems",
  "unevaluatedProperties",
])

/**
 * A JSON Schema without its text for readers. Only annotations go: a property
 * that is itself named `title`, and a `title` inside a `const`, an `enum` or a
 * keyword this file does not know, stay as they are.
 *
 * @param {unknown} schema
 * @returns {unknown}
 */
export function schemaWithoutAnnotations(schema) {
  if (Array.isArray(schema)) return schema.map(schemaWithoutAnnotations)
  if (!schema || typeof schema !== "object") return schema
  return Object.fromEntries(
    Object.entries(schema)
      .filter(([keyword]) => !SCHEMA_ANNOTATIONS.has(keyword))
      .map(([keyword, value]) => {
        if (SUBSCHEMAS.has(keyword)) return [keyword, schemaWithoutAnnotations(value)]
        if (SCHEMA_MAPS.has(keyword)) {
          return [
            keyword,
            Object.fromEntries(
              Object.entries(value).map(([name, entry]) => [name, schemaWithoutAnnotations(entry)]),
            ),
          ]
        }
        return [keyword, value]
      }),
  )
}

/**
 * The sha256 of what a Host and its brain execute: the command catalog without
 * the text it carries for readers (ADR-0175). A field added to the catalog
 * counts until it is taken out here.
 *
 * @param {{ categories: object[], resources: object[], commands: object[] }} payload
 * @returns {string}
 */
export function executionHash({ categories, resources, commands, ...rest }) {
  const executed = {
    ...rest,
    categories: categories.map(({ title: _title, description: _description, ...category }) => category),
    resources: resources.map(({ title: _title, ...resource }) => resource),
    commands: commands.map(
      ({ summary: _summary, description: _description, inputSchema, outputSchema, ...command }) => ({
        ...command,
        inputSchema: schemaWithoutAnnotations(inputSchema),
        outputSchema: schemaWithoutAnnotations(outputSchema),
      }),
    ),
  }
  return createHash("sha256").update(JSON.stringify(executed)).digest("hex")
}
