export const BYTES_PER_MB = 1024 * 1024;

/** Content type of an .xlsx workbook: what the meter import/export endpoints send and accept. */
export const XLSX_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/** Largest bulk-import file the meter import endpoints accept (10 MB). */
export const MAX_IMPORT_FILE_SIZE_BYTES = 10 * BYTES_PER_MB;

/** MIME types accepted for an .xlsx bulk-import upload. `application/octet-stream`/`application/zip` are
 *  included because some browsers/OSes don't report the precise xlsx content type for a `.xlsx` file —
 *  the `.xlsx` extension check (see each importer's own file-validation step) is what actually gates this,
 *  this set only rejects a MIME type that's unambiguously something else. Shared by the Meter importer
 *  (the original, sole consumer) and Phase 4's hierarchy-entity bulk import — promoted here once a second
 *  consumer needed the exact same set, rather than defining it twice. */
export const ACCEPTED_IMPORT_MIME_TYPES = new Set([XLSX_CONTENT_TYPE, 'application/octet-stream', 'application/zip']);
