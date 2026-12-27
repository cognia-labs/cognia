/**
 * One revision for every model catalog a synchronous reader depends on: the
 * OpenRouter live list, the models.dev catalog (and the repository behind it)
 * and the providers plugins register.
 *
 * Those caches live outside the settings store, so a value derived from
 * settings plus a catalog is stale until something says the catalog changed.
 * Writers call {@link bumpProviderCatalogRevision}. Readers key a memo on
 * {@link getProviderCatalogRevision} or follow {@link subscribeProviderCatalog}.
 *
 * The state sits on `globalThis` for the reason the OpenRouter cache does: the
 * CLI bundle holds two copies of these modules, and the copy that writes must
 * reach the copy that reads.
 */

const STATE_KEY = "__cogniaProviderCatalogRevision__"

interface RevisionState {
  revision: number
  listeners: Set<() => void>
}

function state(): RevisionState {
  const holder = globalThis as unknown as { [STATE_KEY]?: RevisionState }
  return (holder[STATE_KEY] ??= { revision: 0, listeners: new Set() })
}

export function getProviderCatalogRevision(): number {
  return state().revision
}

export function bumpProviderCatalogRevision(): void {
  const current = state()
  current.revision += 1
  for (const listener of current.listeners) listener()
}

export function subscribeProviderCatalog(listener: () => void): () => void {
  const { listeners } = state()
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
