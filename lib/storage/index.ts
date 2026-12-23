// Public surface of the storage subsystem. The settings UI imports stats /
// cleanup helpers + types from here so we keep a single curated entry point.

export * from "./types"
export { CATEGORY_INFO, TABLE_TO_CATEGORY, categoryForTable } from "./category-info"
export {
  StorageManager,
  StorageManagerImpl,
  gradeStorageHealth,
  invalidateStorageStatsCache,
} from "./storage-manager"
export {
  cleanupCategories,
  deepCleanup,
  previewCleanup,
  quickCleanup,
  selectableCategories,
  getCleanupTargetKey,
  getCleanupCategoryAvailability,
  suggestCleanup,
} from "./cleanup"
