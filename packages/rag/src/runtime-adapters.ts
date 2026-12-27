import { createStorageBackendReadinessRegistry } from "@cognia/vector/backend-readiness"

export type {
  StorageBackendId,
  StorageBackendCategory,
  StorageBackendReadinessState,
  StorageBackendDiagnostic,
  StorageBackendReadinessRecord,
  StorageBackendReadinessUpdate,
} from "@cognia/vector/backend-readiness"

export const {
  get: getStorageBackendReadiness,
  update: updateStorageBackendReadiness,
  clear: resetStorageBackendReadinessRegistryForTest,
} = createStorageBackendReadinessRegistry()

export interface RAGLogger {
  debug(message: string, data?: Record<string, unknown>): void
  info(message: string, data?: Record<string, unknown>): void
  warn(message: string, data?: Record<string, unknown>): void
  error(message: string, error?: Error | unknown, data?: Record<string, unknown>): void
}

/** What the host lends the package. It has no network transport: it makes no request of its own. */
export interface RAGRuntimeAdapters {
  logger?: Partial<RAGLogger>
}

const noopLogger: RAGLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}

let adapters: RAGRuntimeAdapters = { logger: {} }

export function setRAGRuntimeAdapters(next: RAGRuntimeAdapters): void {
  adapters = {
    logger: {
      ...adapters.logger,
      ...next.logger,
    },
  }
}

export function resetRAGRuntimeAdaptersForTesting(): void {
  adapters = { logger: {} }
  resetStorageBackendReadinessRegistryForTest()
}

export function getRAGLogger(): RAGLogger {
  return {
    debug(message, data) {
      ;(adapters.logger?.debug ?? noopLogger.debug)(message, data)
    },
    info(message, data) {
      ;(adapters.logger?.info ?? noopLogger.info)(message, data)
    },
    warn(message, data) {
      ;(adapters.logger?.warn ?? noopLogger.warn)(message, data)
    },
    error(message, error, data) {
      ;(adapters.logger?.error ?? noopLogger.error)(message, error, data)
    },
  }
}
