export function definePlugin<T>(definition: T): T {
  return definition
}

export function definePluginManifest<T>(manifest: T): T {
  return manifest
}

export function defineLibraryModule<T>(factory: T): T {
  return factory
}
