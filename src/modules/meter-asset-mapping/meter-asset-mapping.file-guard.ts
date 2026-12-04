/**
 * The file guard (CSV encoding / delimiter detection, Excel zip-bomb protection) is shared with the integration file import and lives in `common/files/tabular-file.guard.ts`; this module re-exports it so
 * the mapping parser and its tests keep one import path.
 */
export * from '../../common/files/tabular-file.guard';
