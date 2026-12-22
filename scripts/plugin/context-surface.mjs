/** Node-only, bidirectional verification of the public PluginContext contract. */
import { resolve } from "node:path"
import ts from "typescript"

export function callableContextPaths(program, checker, input, prefix = "", ancestors = new Set()) {
  const type = checker.getNonNullableType(input)
  if (checker.getSignaturesOfType(type, ts.SignatureKind.Call).length) return [prefix]
  if (type.isUnion()) {
    return [
      ...new Set(
        type.types.flatMap((member) =>
          callableContextPaths(program, checker, member, prefix, ancestors)
        )
      ),
    ]
  }
  if (!(type.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection))) return []
  if (ancestors.has(type) || checker.isArrayType(type) || checker.isTupleType(type)) return []
  const declarations = type.getSymbol()?.declarations ?? []
  if (
    declarations.some(
      (declaration) =>
        ts.isClassDeclaration(declaration) ||
        ts.isClassExpression(declaration) ||
        program.isSourceFileDefaultLibrary(declaration.getSourceFile())
    )
  )
    return []
  const next = new Set(ancestors).add(type)
  return checker.getPropertiesOfType(type).flatMap((property) => {
    const declaration = property.valueDeclaration ?? property.declarations?.[0]
    if (!declaration) return []
    const member = checker.getTypeOfSymbolAtLocation(property, declaration)
    return callableContextPaths(
      program,
      checker,
      member,
      prefix ? `${prefix}.${property.name}` : property.name,
      next
    )
  })
}

function contextType(program, checker, sourcePath, exportName) {
  const source = program.getSourceFile(sourcePath)
  if (!source) throw new Error(`Context source is unavailable: ${sourcePath}`)
  const sourceModule = checker.getSymbolAtLocation(source)
  const symbol =
    sourceModule &&
    checker.getExportsOfModule(sourceModule).find((entry) => entry.name === exportName)
  if (!symbol) throw new Error(`Context type ${exportName} is unavailable in ${sourcePath}`)
  return checker.getDeclaredTypeOfSymbol(symbol)
}

export function inspectContextSurface(program, sourcePath, exportName = "PluginContext") {
  const checker = program.getTypeChecker()
  const paths = callableContextPaths(
    program,
    checker,
    contextType(program, checker, sourcePath, exportName)
  )
  if (!paths.length) throw new Error(`Context type ${exportName} has no inspectable methods`)
  return [...new Set(paths)].sort()
}

/**
 * Whether no value of this type can be passed without a plugin function in it.
 * An optional function (`onProgress?`) does not count: a caller that cannot
 * send one leaves it out. Neither does a library object such as `AbortSignal`.
 */
function requiresFunction(program, checker, input, ancestors = new Set()) {
  const type = checker.getNonNullableType(input)
  if (type.getCallSignatures().length || type.getConstructSignatures().length) return true
  if (ancestors.has(type)) return false
  const next = new Set(ancestors).add(type)
  if (type.isUnion())
    return type.types.every((member) => requiresFunction(program, checker, member, next))
  if (type.isTypeParameter()) {
    const constraint = type.getConstraint()
    return constraint ? requiresFunction(program, checker, constraint, next) : false
  }
  if (!(type.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection))) return false
  if (checker.isArrayType(type) || checker.isTupleType(type))
    return checker
      .getTypeArguments(type)
      .some((element) => requiresFunction(program, checker, element, next))
  const declarations = type.getSymbol()?.declarations ?? []
  if (
    declarations.some((declaration) =>
      program.isSourceFileDefaultLibrary(declaration.getSourceFile())
    )
  )
    return false
  return checker.getPropertiesOfType(type).some((property) => {
    if (property.flags & ts.SymbolFlags.Optional) return false
    return requiresFunction(program, checker, checker.getTypeOfSymbol(property), next)
  })
}

/** The context methods among `paths` that cannot be called without passing a function. */
export function callbackContextPaths(program, sourcePath, paths, exportName = "PluginContext") {
  const checker = program.getTypeChecker()
  const root = contextType(program, checker, sourcePath, exportName)
  return paths.filter((path) => {
    let member = root
    for (const segment of path.split(".")) {
      const property = checker.getNonNullableType(member).getProperty(segment)
      if (!property) throw new Error(`Context member is unavailable: ${path}`)
      member = checker.getTypeOfSymbol(property)
    }
    const signatures = checker.getNonNullableType(member).getCallSignatures()
    return (
      signatures.length > 0 &&
      signatures.every((signature) =>
        signature.getParameters().some((parameter) => {
          const declaration = parameter.valueDeclaration
          if (declaration && ts.isParameter(declaration)) {
            if (declaration.questionToken || declaration.initializer || declaration.dotDotDotToken)
              return false
          }
          return requiresFunction(program, checker, checker.getTypeOfSymbol(parameter))
        })
      )
    )
  })
}

export function assertCallbackMarking(catalog, callbackPaths) {
  const callbacks = new Set(callbackPaths)
  const methods = catalog.apiNamespaces.flatMap((namespace) => namespace.methods)
  const wrong = methods.filter(
    (method) => callbacks.has(method.id) !== (method.takesCallback === true)
  )
  if (wrong.length) {
    throw new Error(
      [
        "API catalog takesCallback differs from the PluginContext signatures:",
        ...wrong.map(({ id }) =>
          callbacks.has(id)
            ? `- ${id} requires a function; set "takesCallback": true`
            : `- ${id} requires no function; remove takesCallback`
        ),
      ].join("\n")
    )
  }
}

export function assertContextSurfaceParity(catalog, actualPaths) {
  const actual = new Set(actualPaths)
  const declared = new Set(
    catalog.apiNamespaces.flatMap((namespace) => namespace.methods.map((method) => method.id))
  )
  const missing = [...actual].filter((path) => !declared.has(path)).sort()
  const absent = [...declared].filter((path) => !actual.has(path)).sort()
  if (missing.length || absent.length) {
    throw new Error(
      [
        "PluginContext and API catalog differ:",
        ...missing.map((path) => `- missing catalog method ${path}`),
        ...absent.map((path) => `- catalog method has no public context member ${path}`),
      ].join("\n")
    )
  }
}

export function verifyPublicContextSurface(repoRoot, catalog) {
  const configPath = resolve(repoRoot, "tsconfig.json")
  const config = ts.readConfigFile(configPath, ts.sys.readFile)
  if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, "\n"))
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, repoRoot)
  const sourcePath = resolve(repoRoot, "packages/plugin-contract/src/types/plugin/plugin.ts")
  const program = ts.createProgram([sourcePath], {
    ...parsed.options,
    noEmit: true,
    incremental: false,
    tsBuildInfoFile: undefined,
  })
  const paths = inspectContextSurface(program, sourcePath)
  assertContextSurfaceParity(catalog, paths)
  assertCallbackMarking(catalog, callbackContextPaths(program, sourcePath, paths))
}
