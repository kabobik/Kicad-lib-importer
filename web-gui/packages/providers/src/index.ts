export { FileSystemAccessProvider } from './fs-access';
export {
  ZipAndFolderFallbackProvider,
  FflateArchiveExporter,
  downloadProjectZip,
} from './zip-folder';
export { NewProjectProvider } from './new-project';
export { DemoProvider } from './demo';
export {
  StandardLibraryProvider,
  SqliteDblLibraryProvider,
  type KicadDblLibraryConfig,
} from './libraries';
export {
  LIBRARY_CACHE_DB_NAME,
  LIBRARY_CACHE_DB_VERSION,
  LIBRARY_SOURCES_STORE,
  LIBRARY_ENTRIES_STORE,
  LIBRARY_SEXPRS_STORE,
  LIBRARY_HANDLES_STORE,
  LIBRARY_BLOBS_STORE,
  IndexedDbLibraryCache,
  BaseLibraryRegistry,
  BaseLibraryProvider,
  buildLibrarySexprCacheKey,
  type FsLibFileLike,
  type FsLibFileHandleLike,
  type FsLibDirectoryHandleLike,
  type StoredLibraryHandle,
  type StoredHandleWrapper,
  type StoredHandleRecord,
  type IndexedLibraryEntry,
  type BaseLibraryRegistryOptions,
} from './base-libraries.js';
export {
  loadSqlJs,
  extractDatabaseFilename,
  quoteSqlIdent,
  parseKicadDblConfig,
  queryKicadDblDatabase,
  autoDiscoverSqliteDatabase,
  type KicadDblFieldSpec,
  type KicadDblLibrarySpec,
  type ParsedKicadDblConfig,
  type SqliteQueryParams,
} from './sqlite-dbl-engine';
export {
  validateHttpLibraryUrl,
  parseKicadHttplibConfig,
  fetchHttpLibraryCatalog,
  type ParsedKicadHttplibConfig,
  type HttpLibraryFetchOptions,
  type HttpLibraryCatalogResult,
} from './http-library-client';
export * from './profile';
